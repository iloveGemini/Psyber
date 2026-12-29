import 'package:flutter/foundation.dart';

import '../../features/space/space_models.dart';

/// 门状态枚举（与后端 /api/v1/door 契约严格对齐）
enum DoorState {
  open,
  quiet,
  closed,
  coolingOff,
  departed;

  static DoorState fromWire(String? raw) {
    switch (raw) {
      case 'quiet':
        return DoorState.quiet;
      case 'closed':
        return DoorState.closed;
      case 'cooling_off':
        return DoorState.coolingOff;
      case 'departed':
        return DoorState.departed;
      case 'open':
      default:
        return DoorState.open;
    }
  }

  bool get isDoorNoteMode =>
      this == DoorState.closed || this == DoorState.coolingOff;

  bool get isReadOnly => this == DoorState.departed;
}

@immutable
class ConnectionProfile {
  const ConnectionProfile({
    required this.baseUrl,
    required this.token,
    required this.deviceId,
    required this.instanceId,
    required this.deviceName,
    this.backupUrls = const <String>[],
  });

  final String baseUrl;
  final String token;
  final String deviceId;
  final String instanceId;
  final String deviceName;

  /// 同一实例的其他候选可达地址（如家里局域网 IP + Tailscale 100.x.y.z），用于内外网切换无感自愈。
  final List<String> backupUrls;

  static String _normUrl(String raw) {
    final trimmed = raw.trim();
    if (trimmed.endsWith('/')) {
      return trimmed.substring(0, trimmed.length - 1);
    }
    return trimmed;
  }

  static List<String> _mergeBackupList({
    required String activeUrl,
    required Iterable<String> primary,
    Iterable<String> secondary = const <String>[],
  }) {
    final activeNorm = _normUrl(activeUrl);
    final seen = <String>{if (activeNorm.isNotEmpty) activeNorm};
    final out = <String>[];
    void addAll(Iterable<String> list) {
      for (final item in list) {
        final norm = _normUrl(item);
        if (norm.isEmpty || !seen.add(norm)) continue;
        out.add(norm);
        if (out.length >= 8) break;
      }
    }

    addAll(primary);
    if (out.length < 8) {
      addAll(secondary);
    }
    return List<String>.unmodifiable(out);
  }

  /// 将新学到的候选地址（如服务端下发的局域网 + Tailscale 地址）合并进 backupUrls；无变化返回自身。
  ConnectionProfile withMergedBackupUrls(Iterable<String> incoming) {
    final merged = _mergeBackupList(
      activeUrl: baseUrl,
      primary: incoming,
      secondary: backupUrls,
    );
    if (merged.length == backupUrls.length) {
      var same = true;
      for (var i = 0; i < merged.length; i++) {
        if (merged[i] != backupUrls[i]) {
          same = false;
          break;
        }
      }
      if (same) return this;
    }
    return ConnectionProfile(
      baseUrl: baseUrl,
      token: token,
      deviceId: deviceId,
      instanceId: instanceId,
      deviceName: deviceName,
      backupUrls: merged,
    );
  }

  /// 切换到新的可达主地址，并将旧主地址保留进 backupUrls（便于回家/出门双向无感切回）。
  ConnectionProfile switchedToBaseUrl(
    String nextBaseUrl, {
    Iterable<String> extraCandidates = const <String>[],
  }) {
    final nextNorm = _normUrl(nextBaseUrl);
    final merged = _mergeBackupList(
      activeUrl: nextNorm,
      primary: <String>[baseUrl, ...backupUrls],
      secondary: extraCandidates,
    );
    return ConnectionProfile(
      baseUrl: nextNorm,
      token: token,
      deviceId: deviceId,
      instanceId: instanceId,
      deviceName: deviceName,
      backupUrls: merged,
    );
  }

  factory ConnectionProfile.fromJson(Map<String, dynamic> json) {
    final baseUrl = (json['baseUrl'] as String? ?? '').trim();
    final rawBackups = json['backupUrls'];
    final parsedBackups = rawBackups is List<dynamic>
        ? rawBackups.whereType<String>()
        : const <String>[];
    return ConnectionProfile(
      baseUrl: baseUrl,
      token: (json['token'] as String? ?? '').trim(),
      deviceId: (json['deviceId'] as String? ?? '').trim(),
      instanceId: (json['instanceId'] as String? ?? '').trim(),
      deviceName: (json['deviceName'] as String? ?? 'Psyber Client').trim(),
      backupUrls: _mergeBackupList(activeUrl: baseUrl, primary: parsedBackups),
    );
  }

  Map<String, dynamic> toJson() => {
        'baseUrl': baseUrl,
        'token': token,
        'deviceId': deviceId,
        'instanceId': instanceId,
        'deviceName': deviceName,
        if (backupUrls.isNotEmpty) 'backupUrls': backupUrls,
      };

  String resolveMediaUrl(String relativePath) {
    final cleanBase = baseUrl.endsWith('/')
        ? baseUrl.substring(0, baseUrl.length - 1)
        : baseUrl;
    final path = relativePath.startsWith('/') ? relativePath : '/$relativePath';
    return '$cleanBase$path';
  }
}

@immutable
class IdentityInfo {
  const IdentityInfo({
    this.residentName,
    this.residentPronoun,
    this.named = false,
    this.userName,
    this.userPronoun,
  });

  static const IdentityInfo empty = IdentityInfo();

  final String? residentName;
  final String? residentPronoun;
  final bool named;
  final String? userName;
  final String? userPronoun;

  String get displayResidentName =>
      (residentName != null && residentName!.trim().isNotEmpty)
          ? residentName!.trim()
          : 'Psyber';

  String get residentSubject => displayResidentName;

  String get avatarInitial {
    final name = residentName?.trim();
    if (name != null && name.isNotEmpty) {
      return String.fromCharCode(name.runes.first);
    }
    return 'P';
  }

  factory IdentityInfo.fromJson(Map<String, dynamic> json) {
    String? clean(Object? v) {
      if (v is! String) return null;
      final t = v.trim();
      return t.isEmpty ? null : t;
    }

    return IdentityInfo(
      residentName: clean(json['residentName']),
      residentPronoun: clean(json['residentPronoun']),
      named: json['named'] == true,
      userName: clean(json['userName']),
      userPronoun: clean(json['userPronoun']),
    );
  }
}

@immutable
class GenesisStatus {
  const GenesisStatus({
    required this.initialized,
    required this.named,
    required this.hasChatProvider,
    required this.timezone,
    required this.sleepStart,
    required this.sleepEnd,
    this.residentName,
    this.residentPronoun,
    this.userName,
    this.userPronoun,
    this.serverUrls = const <String>[],
  });

  static const GenesisStatus completedDefault = GenesisStatus(
    initialized: true,
    named: true,
    hasChatProvider: true,
    timezone: 'Asia/Shanghai',
    sleepStart: '23:30',
    sleepEnd: '07:30',
  );

  final bool initialized;
  final bool named;
  final bool hasChatProvider;
  final String timezone;
  final String sleepStart;
  final String sleepEnd;
  final String? residentName;
  final String? residentPronoun;
  final String? userName;
  final String? userPronoun;
  final List<String> serverUrls;

  IdentityInfo toIdentityInfo() => IdentityInfo(
        residentName: residentName,
        residentPronoun: residentPronoun,
        named: named,
        userName: userName,
        userPronoun: userPronoun,
      );

  factory GenesisStatus.fromJson(Map<String, dynamic> json) {
    final sleep = json['sleepWindow'];
    final sleepMap = sleep is Map<String, dynamic> ? sleep : const <String, dynamic>{};
    String? clean(Object? v) {
      if (v is! String) return null;
      final t = v.trim();
      return t.isEmpty ? null : t;
    }

    return GenesisStatus(
      initialized: json['initialized'] == true,
      named: json['named'] == true,
      hasChatProvider: json['hasChatProvider'] == true,
      timezone: json['timezone'] as String? ?? 'Asia/Shanghai',
      sleepStart: sleepMap['start'] as String? ?? '23:30',
      sleepEnd: sleepMap['end'] as String? ?? '07:30',
      residentName: clean(json['residentName']),
      residentPronoun: clean(json['residentPronoun']),
      userName: clean(json['userName']),
      userPronoun: clean(json['userPronoun']),
      serverUrls: (json['serverUrls'] is List<dynamic>)
          ? (json['serverUrls'] as List<dynamic>)
              .whereType<String>()
              .map((u) => u.trim())
              .where((u) => u.isNotEmpty)
              .toList(growable: false)
          : const <String>[],
    );
  }
}

@immutable
class UploadedMedia {
  const UploadedMedia({
    required this.hash,
    required this.url,
    required this.mimeType,
    required this.size,
  });

  final String hash;
  final String url;
  final String mimeType;
  final int size;

  factory UploadedMedia.fromJson(Map<String, dynamic> json) {
    return UploadedMedia(
      hash: json['hash'] as String? ?? '',
      url: json['url'] as String? ?? '',
      mimeType: json['mimeType'] as String? ?? 'application/octet-stream',
      size: (json['size'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class HealthInfo {
  const HealthInfo({
    required this.ok,
    required this.version,
    required this.instanceId,
    required this.serverTimeMs,
    this.memoryMcpEnabled = false,
  });

  final bool ok;
  final String version;
  final String instanceId;
  final int serverTimeMs;
  final bool memoryMcpEnabled;

  factory HealthInfo.fromJson(Map<String, dynamic> json) {
    return HealthInfo(
      ok: json['ok'] == true,
      version: json['version'] as String? ?? '0.0.0',
      instanceId: json['instanceId'] as String? ?? '',
      serverTimeMs: (json['serverTimeMs'] as num?)?.toInt() ?? 0,
      memoryMcpEnabled: json['memoryMcpEnabled'] == true,
    );
  }
}

@immutable
class DoorStatus {
  const DoorStatus({
    required this.state,
    required this.note,
    required this.updatedAt,
    required this.unreadDoorNotes,
    this.moodText,
    this.moodUpdatedAt = 0,
    this.coolingOffStartedAt,
    this.departedAt,
    this.farewell,
    this.residentDndActive = false,
  });

  static const DoorStatus initial = DoorStatus(
    state: DoorState.open,
    note: null,
    updatedAt: 0,
    unreadDoorNotes: 0,
  );

  final DoorState state;
  final String? note;
  final String? moodText;
  final int moodUpdatedAt;
  final int updatedAt;
  final int unreadDoorNotes;
  final int? coolingOffStartedAt;
  final int? departedAt;
  final String? farewell;
  final bool residentDndActive;

  factory DoorStatus.fromJson(Map<String, dynamic> json) {
    final rawMood = json['moodText'] as String?;
    return DoorStatus(
      state: DoorState.fromWire(json['state'] as String?),
      note: json['note'] as String?,
      moodText: rawMood != null && rawMood.trim().isNotEmpty ? rawMood.trim() : null,
      moodUpdatedAt: (json['moodUpdatedAt'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
      unreadDoorNotes: (json['unreadDoorNotes'] as num?)?.toInt() ?? 0,
      coolingOffStartedAt: (json['coolingOffStartedAt'] as num?)?.toInt(),
      departedAt: (json['departedAt'] as num?)?.toInt(),
      farewell: json['farewell'] as String?,
      residentDndActive: json['residentDndActive'] == true,
    );
  }

  DoorStatus copyWith({
    DoorState? state,
    String? note,
    bool clearNote = false,
    String? moodText,
    bool clearMoodText = false,
    int? moodUpdatedAt,
    int? updatedAt,
    int? unreadDoorNotes,
    int? coolingOffStartedAt,
    bool clearCoolingOffStartedAt = false,
    int? departedAt,
    String? farewell,
    bool? residentDndActive,
  }) {
    return DoorStatus(
      state: state ?? this.state,
      note: clearNote ? null : (note ?? this.note),
      moodText: clearMoodText ? null : (moodText ?? this.moodText),
      moodUpdatedAt: moodUpdatedAt ?? this.moodUpdatedAt,
      updatedAt: updatedAt ?? this.updatedAt,
      unreadDoorNotes: unreadDoorNotes ?? this.unreadDoorNotes,
      coolingOffStartedAt: clearCoolingOffStartedAt
          ? null
          : (coolingOffStartedAt ?? this.coolingOffStartedAt),
      departedAt: departedAt ?? this.departedAt,
      farewell: farewell ?? this.farewell,
      residentDndActive: residentDndActive ?? this.residentDndActive,
    );
  }
}

@immutable
class StickerView {
  const StickerView({
    required this.id,
    required this.label,
    required this.url,
    this.description = '',
    this.pack = 'default',
    this.useCount = 0,
    this.userUseCount = 0,
    this.userLastUsedAt,
  });

  final String id;
  final String label;
  final String url;
  final String description;
  final String pack;
  final int useCount;
  final int userUseCount;
  final int? userLastUsedAt;

  factory StickerView.fromJson(Map<String, dynamic> json) {
    return StickerView(
      id: json['id'] as String? ?? '',
      label: json['label'] as String? ?? '',
      url: json['url'] as String? ?? '',
      description: json['description'] as String? ?? '',
      pack: json['pack'] as String? ?? 'default',
      useCount: (json['useCount'] as num?)?.toInt() ?? 0,
      userUseCount: (json['userUseCount'] as num?)?.toInt() ?? 0,
      userLastUsedAt: (json['userLastUsedAt'] as num?)?.toInt(),
    );
  }
}

@immutable
class AtmosphereSpec {
  const AtmosphereSpec({
    required this.tone,
    required this.intensity,
    required this.durationSec,
  });

  /// warm / cool / dim / bright / neutral
  final String tone;

  /// subtle / noticeable
  final String intensity;
  final int durationSec;

  factory AtmosphereSpec.fromJson(Map<String, dynamic> json) {
    return AtmosphereSpec(
      tone: json['tone'] as String? ?? 'neutral',
      intensity: json['intensity'] as String? ?? 'subtle',
      durationSec: ((json['durationSec'] as num?)?.toInt() ?? 15).clamp(3, 120),
    );
  }
}

@immutable
class InlineImageView {
  const InlineImageView({
    required this.hash,
    required this.url,
  });

  final String hash;
  final String url;

  factory InlineImageView.fromJson(Map<String, dynamic> json) {
    return InlineImageView(
      hash: (json['hash'] as String? ?? '').trim(),
      url: (json['url'] as String? ?? '').trim(),
    );
  }
}

@immutable
class ExpressionPayload {
  const ExpressionPayload({
    this.haptic,
    this.atmosphere,
    this.motion,
    this.sticker,
    this.image,
  });

  final String? haptic;
  final AtmosphereSpec? atmosphere;
  final String? motion;
  final StickerView? sticker;
  final InlineImageView? image;

  factory ExpressionPayload.fromJson(Map<String, dynamic> json) {
    final rawAtm = json['atmosphere'];
    final rawSticker = json['sticker'];
    final rawImage = json['image'];
    final parsedImage = rawImage is Map<String, dynamic>
        ? InlineImageView.fromJson(rawImage)
        : null;
    return ExpressionPayload(
      haptic: json['haptic'] as String?,
      atmosphere: rawAtm is Map<String, dynamic>
          ? AtmosphereSpec.fromJson(rawAtm)
          : null,
      motion: json['motion'] as String?,
      sticker: rawSticker is Map<String, dynamic>
          ? StickerView.fromJson(rawSticker)
          : null,
      image: parsedImage != null && parsedImage.hash.isNotEmpty && parsedImage.url.isNotEmpty
          ? parsedImage
          : null,
    );
  }
}

@immutable
class ToolSummaryItem {
  const ToolSummaryItem({
    required this.name,
    required this.label,
    required this.ok,
    this.kind = 'general',
    this.screenshotUrl,
    this.previewImageUrl,
    this.previewAudioUrl,
    this.previewDurationSec,
    this.reason,
    this.detail,
  });

  final String name;
  final String label;
  final bool ok;
  final String kind;
  final String? screenshotUrl;
  final String? previewImageUrl;
  final String? previewAudioUrl;
  final int? previewDurationSec;
  final String? reason;
  final String? detail;

  bool get isScreen => kind == 'screen' || name == 'look_at_screen';
  bool get isAudio => kind == 'audio';
  bool get isCinemaFrame => name == 'cinema.get_frame_at';
  bool get isMusicListen => name == 'music_listen';
  bool get hasPreviewImage => (previewImageUrl?.trim().isNotEmpty ?? false);
  bool get hasPreviewAudio => (previewAudioUrl?.trim().isNotEmpty ?? false);
  bool get isStandaloneCard =>
      isScreen ||
      isAudio ||
      (isCinemaFrame && (hasPreviewImage || hasPreviewAudio)) ||
      (isMusicListen && hasPreviewAudio);

  factory ToolSummaryItem.fromJson(Map<String, dynamic> json) {
    final rawDetail = json['detail'] as String?;
    return ToolSummaryItem(
      name: json['name'] as String? ?? '',
      label: json['label'] as String? ?? '',
      ok: json['ok'] != false,
      kind: json['kind'] as String? ?? 'general',
      screenshotUrl: json['screenshotUrl'] as String?,
      previewImageUrl: json['previewImageUrl'] as String?,
      previewAudioUrl: json['previewAudioUrl'] as String?,
      previewDurationSec: (json['previewDurationSec'] as num?)?.toInt(),
      reason: json['reason'] as String?,
      detail: rawDetail != null && rawDetail.trim().isNotEmpty ? rawDetail.trim() : null,
    );
  }
}

@immutable
class ToolProgressItem {
  const ToolProgressItem({
    required this.callId,
    required this.name,
    required this.label,
    required this.status,
    this.kind = 'general',
    this.step,
    this.screenshotUrl,
    this.previewImageUrl,
    this.previewAudioUrl,
    this.previewDurationSec,
    this.reason,
    this.detail,
  });

  final String callId;
  final String name;
  final String label;
  final String status;
  final String kind;
  final int? step;
  final String? screenshotUrl;
  final String? previewImageUrl;
  final String? previewAudioUrl;
  final int? previewDurationSec;
  final String? reason;
  final String? detail;

  bool get isScreen => kind == 'screen' || name == 'look_at_screen';
  bool get isAudio => kind == 'audio';
  bool get isCinemaFrame => name == 'cinema.get_frame_at';
  bool get isMusicListen => name == 'music_listen';
  bool get hasPreviewImage => (previewImageUrl?.trim().isNotEmpty ?? false);
  bool get hasPreviewAudio => (previewAudioUrl?.trim().isNotEmpty ?? false);
  bool get isStandaloneCard =>
      isScreen ||
      isAudio ||
      (isCinemaFrame && (status == 'running' || hasPreviewImage || hasPreviewAudio)) ||
      (isMusicListen && (status == 'running' || hasPreviewAudio));

  factory ToolProgressItem.fromJson(Map<String, dynamic> json) {
    final rawDetail = json['detail'] as String?;
    return ToolProgressItem(
      callId: json['callId'] as String? ?? '',
      name: json['name'] as String? ?? '',
      label: json['label'] as String? ?? (json['name'] as String? ?? ''),
      status: json['status'] as String? ?? 'running',
      kind: json['kind'] as String? ?? 'general',
      step: (json['step'] as num?)?.toInt(),
      screenshotUrl: json['screenshotUrl'] as String?,
      previewImageUrl: json['previewImageUrl'] as String?,
      previewAudioUrl: json['previewAudioUrl'] as String?,
      previewDurationSec: (json['previewDurationSec'] as num?)?.toInt(),
      reason: json['reason'] as String?,
      detail: rawDetail != null && rawDetail.trim().isNotEmpty ? rawDetail.trim() : null,
    );
  }
}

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

@immutable
class TurnJournalStep {
  const TurnJournalStep({
    required this.step,
    this.thinking = '',
    this.progressTools = const <ToolProgressItem>[],
    this.summaryTools = const <ToolSummaryItem>[],
  });

  final int step;
  final String thinking;
  final List<ToolProgressItem> progressTools;
  final List<ToolSummaryItem> summaryTools;

  TurnJournalStep copyWith({
    String? thinking,
    List<ToolProgressItem>? progressTools,
    List<ToolSummaryItem>? summaryTools,
  }) {
    return TurnJournalStep(
      step: step,
      thinking: thinking ?? this.thinking,
      progressTools: progressTools ?? this.progressTools,
      summaryTools: summaryTools ?? this.summaryTools,
    );
  }

  factory TurnJournalStep.fromJson(Map<String, dynamic> json) {
    final rawTools = json['tools'];
    final tools = <ToolSummaryItem>[];
    if (rawTools is List<dynamic>) {
      for (final item in rawTools) {
        if (item is Map<String, dynamic>) {
          tools.add(ToolSummaryItem.fromJson(item));
        }
      }
    }
    return TurnJournalStep(
      step: (json['step'] as num?)?.toInt() ?? 0,
      thinking: json['thinking'] as String? ?? '',
      summaryTools: tools,
    );
  }
}

@immutable
class VideoClipInfo {
  const VideoClipInfo({
    required this.durationSec,
    required this.frameHashes,
    this.mediaHash,
    this.mimeType,
  });

  final double durationSec;
  final List<String> frameHashes;
  final String? mediaHash;
  final String? mimeType;

  bool get hasRawVideo => mediaHash != null && mediaHash!.isNotEmpty;

  factory VideoClipInfo.fromJson(Map<String, dynamic> json) {
    final rawHashes = json['frameHashes'];
    final hashes = <String>[];
    if (rawHashes is List<dynamic>) {
      for (final h in rawHashes) {
        if (h is String && h.isNotEmpty) hashes.add(h);
      }
    }
    final rawMediaHash = json['mediaHash'];
    final mediaHash = rawMediaHash is String && rawMediaHash.trim().isNotEmpty
        ? rawMediaHash.trim()
        : null;
    final rawMimeType = json['mimeType'];
    final mimeType = rawMimeType is String && rawMimeType.trim().isNotEmpty
        ? rawMimeType.trim()
        : null;
    return VideoClipInfo(
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0.0,
      frameHashes: hashes,
      mediaHash: mediaHash,
      mimeType: mimeType,
    );
  }

  Map<String, dynamic> toJson() => {
        'durationSec': durationSec,
        'frameHashes': frameHashes,
        if (mediaHash != null && mediaHash!.isNotEmpty) 'mediaHash': mediaHash,
        if (mimeType != null && mimeType!.isNotEmpty) 'mimeType': mimeType,
      };
}

@immutable
class VoiceClipInfo {
  const VoiceClipInfo({
    required this.mediaHash,
    required this.durationSec,
    this.mimeType = 'audio/mp4',
    this.source = 'mic',
  });

  final String mediaHash;
  final double durationSec;
  final String mimeType;
  final String source;

  bool get isSystemAudio => source == 'system_audio';

  factory VoiceClipInfo.fromJson(Map<String, dynamic> json) {
    final rawSource = (json['source'] as String? ?? 'mic').trim();
    return VoiceClipInfo(
      mediaHash: (json['mediaHash'] as String? ?? '').trim(),
      durationSec: (json['durationSec'] as num?)?.toDouble() ?? 0.0,
      mimeType: (json['mimeType'] as String? ?? 'audio/mp4').trim(),
      source: rawSource == 'system_audio' ? 'system_audio' : 'mic',
    );
  }

  Map<String, dynamic> toJson() => {
        'mediaHash': mediaHash,
        'durationSec': durationSec,
        'mimeType': mimeType,
        if (isSystemAudio) 'source': source,
      };
}

@immutable
class ContextUsageInfo {
  const ContextUsageInfo({
    required this.usedTokens,
    required this.limitTokens,
    required this.ratio,
  });

  final int usedTokens;
  final int limitTokens;
  final double ratio;

  factory ContextUsageInfo.fromJson(Map<String, dynamic> json) {
    return ContextUsageInfo(
      usedTokens: (json['usedTokens'] as num?)?.toInt() ?? 0,
      limitTokens: (json['limitTokens'] as num?)?.toInt() ?? 150000,
      ratio: ((json['ratio'] as num?)?.toDouble() ?? 0.0).clamp(0.0, 1.0),
    );
  }
}

@immutable
class TurnFailureState {
  const TurnFailureState({
    required this.code,
    required this.message,
    required this.retryable,
    this.turnId,
  });

  final String? turnId;
  final String code;
  final String message;
  final bool retryable;
}

@immutable
class TurnSilenceNotice {
  const TurnSilenceNotice({
    required this.turnId,
    required this.ownTime,
    required this.createdAt,
  });

  final String turnId;
  final bool ownTime;
  final int createdAt;
}

@immutable
class WrapUpResult {
  const WrapUpResult({
    required this.oldSessionId,
    required this.newSessionId,
    required this.queued,
    this.wrapped = false,
  });

  final String oldSessionId;
  final String newSessionId;
  final bool queued;
  final bool wrapped;

  factory WrapUpResult.fromJson(Map<String, dynamic> json) {
    return WrapUpResult(
      oldSessionId: json['oldSessionId'] as String? ?? '',
      newSessionId: json['newSessionId'] as String? ?? '',
      queued: json['queued'] == true,
      wrapped: json['wrapped'] == true,
    );
  }
}

@immutable
class ShareCardItem {
  const ShareCardItem({
    required this.id,
    required this.title,
    required this.content,
    this.images = const <String>[],
    this.createdAt = 0,
    this.openedAt,
  });

  final String id;
  final String title;
  final String content;
  final List<String> images;
  final int createdAt;
  final int? openedAt;

  bool get isOpened => openedAt != null;

  ShareCardItem copyWith({int? openedAt}) {
    return ShareCardItem(
      id: id,
      title: title,
      content: content,
      images: images,
      createdAt: createdAt,
      openedAt: openedAt ?? this.openedAt,
    );
  }

  factory ShareCardItem.fromJson(Map<String, dynamic> json) {
    final rawImages = json['images'];
    return ShareCardItem(
      id: json['id'] as String? ?? '',
      title: json['title'] as String? ?? '分享',
      content: json['content'] as String? ?? '',
      images: rawImages is List
          ? rawImages.whereType<String>().toList(growable: false)
          : const <String>[],
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      openedAt: (json['openedAt'] as num?)?.toInt(),
    );
  }
}

@immutable
class UserStatus {
  const UserStatus({
    this.moodText,
    this.undisturbed = false,
    this.updatedAt = 0,
  });

  static const UserStatus initial = UserStatus();

  final String? moodText;
  final bool undisturbed;
  final int updatedAt;

  UserStatus copyWith({
    String? moodText,
    bool clearMood = false,
    bool? undisturbed,
    int? updatedAt,
  }) {
    return UserStatus(
      moodText: clearMood ? null : (moodText ?? this.moodText),
      undisturbed: undisturbed ?? this.undisturbed,
      updatedAt: updatedAt ?? this.updatedAt,
    );
  }

  factory UserStatus.fromJson(Map<String, dynamic> json) {
    final rawMood = json['moodText'] as String?;
    return UserStatus(
      moodText: rawMood != null && rawMood.trim().isNotEmpty ? rawMood.trim() : null,
      undisturbed: json['undisturbed'] == true,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class ResidentStatus {
  const ResidentStatus({
    this.moodText,
    this.updatedAt = 0,
  });

  static const ResidentStatus initial = ResidentStatus();

  final String? moodText;
  final int updatedAt;

  ResidentStatus copyWith({
    String? moodText,
    bool clearMood = false,
    int? updatedAt,
  }) {
    return ResidentStatus(
      moodText: clearMood ? null : (moodText ?? this.moodText),
      updatedAt: updatedAt ?? this.updatedAt,
    );
  }

  factory ResidentStatus.fromJson(Map<String, dynamic> json) {
    final rawMood = json['moodText'] as String?;
    return ResidentStatus(
      moodText: rawMood != null && rawMood.trim().isNotEmpty ? rawMood.trim() : null,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
    );
  }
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

@immutable
class MessageBlock {
  const MessageBlock.text(this.text)
      : type = 'text',
        sticker = null,
        image = null;

  const MessageBlock.sticker(this.sticker)
      : type = 'sticker',
        text = '',
        image = null;

  const MessageBlock.image(this.image)
      : type = 'image',
        text = '',
        sticker = null;

  final String type;
  final String text;
  final StickerView? sticker;
  final InlineImageView? image;

  bool get isText => type == 'text';
  bool get isSticker => type == 'sticker' && sticker != null;
  bool get isImage => type == 'image' && image != null;

  static MessageBlock? fromJson(Map<String, dynamic> json) {
    final type = json['type'] as String? ?? '';
    if (type == 'text') {
      final text = json['text'] as String? ?? '';
      if (text.isEmpty) return null;
      return MessageBlock.text(text);
    }
    if (type == 'sticker') {
      final id = json['id'] as String? ?? '';
      if (id.isEmpty) return null;
      return MessageBlock.sticker(
        StickerView(
          id: id,
          label: json['label'] as String? ?? id,
          url: json['url'] as String? ?? '',
        ),
      );
    }
    if (type == 'image') {
      final hash = (json['hash'] as String? ?? '').trim();
      final url = (json['url'] as String? ?? '').trim();
      if (hash.isEmpty || url.isEmpty) return null;
      return MessageBlock.image(InlineImageView(hash: hash, url: url));
    }
    return null;
  }
}

@immutable
class TimelineItem {
  const TimelineItem({
    required this.id,
    required this.seq,
    required this.sessionId,
    required this.role,
    required this.kind,
    required this.content,
    required this.createdAt,
    this.turnId,
    this.clientMessageId,
    this.groupId,
    this.version = 1,
    this.versionCount = 1,
    this.activity,
    this.thinking,
    this.attachments = const <String>[],
    this.sticker,
    this.blocks = const <MessageBlock>[],
    this.expressions = const <ExpressionPayload>[],
    this.shares = const <ShareCardItem>[],
    this.deskCards = const <DeskCardItem>[],
    this.musicHandovers = const <MusicHandoverView>[],
    this.drawerRequests = const <DrawerAccessRequestItem>[],
    this.scheduleCards = const <ScheduleCardItem>[],
    this.cinemaProposals = const <CinemaCharacterProposal>[],
    this.watchInvites = const <WatchInviteCardItem>[],
    this.userShare,
    this.toolSummary = const <ToolSummaryItem>[],
    this.journalSteps = const <TurnJournalStep>[],
    this.model,
    this.videoClip,
    this.voiceClip,
    this.attachmentDigest,
    this.attachmentDigestStatus,
    this.cinemaSnapshot,
    this.cinemaDigest,
    this.cinemaDigestStatus,
    this.recallCount,
    this.aborted = false,
    this.retracted = false,
    this.retractedBy,
    this.urgent = false,
    this.openedAt,
    this.readByResident = false,
    this.wakePhrase,
    this.silent = false,
    this.ownTime = false,
    this.wakeCategories = const <String>[],
  });

  final String id;
  final int seq;
  final String sessionId;
  final String? turnId;
  final String? clientMessageId;
  final String? groupId;
  final int version;
  final int versionCount;
  final String? activity;
  final String role;
  final String kind;
  final String content;
  final String? thinking;
  final List<String> attachments;
  final StickerView? sticker;
  final List<MessageBlock> blocks;
  final List<ExpressionPayload> expressions;
  final List<ShareCardItem> shares;
  final List<DeskCardItem> deskCards;
  final List<MusicHandoverView> musicHandovers;
  final List<DrawerAccessRequestItem> drawerRequests;
  final List<ScheduleCardItem> scheduleCards;
  final List<CinemaCharacterProposal> cinemaProposals;
  final List<WatchInviteCardItem> watchInvites;
  final UserShareCardItem? userShare;
  final List<ToolSummaryItem> toolSummary;
  final List<TurnJournalStep> journalSteps;
  final String? model;
  final VideoClipInfo? videoClip;
  final VoiceClipInfo? voiceClip;
  final String? attachmentDigest;
  final String? attachmentDigestStatus;
  final CinemaTurnSnapshot? cinemaSnapshot;
  final String? cinemaDigest;
  final String? cinemaDigestStatus;
  final int? recallCount;
  final bool aborted;
  final bool retracted;
  final String? retractedBy;
  final bool urgent;
  final int? openedAt;
  final bool readByResident;
  final String? wakePhrase;
  final bool silent;
  final bool ownTime;
  final List<String> wakeCategories;
  final int createdAt;

  bool get isWakeTrigger => kind == 'wake_trigger';
  bool get isCinemaWakeTrigger =>
      isWakeTrigger &&
      (content.contains('一起看《') || wakePhrase == '一起看视频时醒的');
  bool get isCinemaRelay => kind == 'cinema_relay';
  bool get isSilentWake => kind == 'wake' && silent;
  bool get isUser => role == 'user' && !isWakeTrigger && !isCinemaRelay;
  bool get isAssistant => role == 'assistant';
  bool get isDoorNote => kind == 'door_note';
  bool get isOpened => openedAt != null;
  bool get isMemoryTask => kind == 'memory_task';
  bool get isSilence => kind == 'silence' || isSilentWake;
  bool get isShareOpened => kind == 'share.opened';
  bool get isHubNoteOpened => kind == 'hub.note.opened';
  bool get isHubNoteAdded => kind == 'hub.note.added';
  bool get isDoorNoteOpened => kind == 'door_note.opened';
  bool get isSystemNotice =>
      role == 'system' ||
      kind == 'door.updated' ||
      kind == 'mood.updated' ||
      kind == 'avatar.updated' ||
      kind == 'privacy.peeked' ||
      kind == 'relationship.departed' ||
      kind == 'activity_event';

  factory TimelineItem.fromJson(Map<String, dynamic> json) {
    final meta = json['metadata'];
    final metaMap = meta is Map<String, dynamic> ? meta : const <String, dynamic>{};
    final rawSticker = json['sticker'];
    final rawBlocks = json['blocks'] ?? metaMap['blocks'];
    final blocks = <MessageBlock>[];
    if (rawBlocks is List<dynamic>) {
      for (final item in rawBlocks) {
        if (item is Map<String, dynamic>) {
          final parsed = MessageBlock.fromJson(item);
          if (parsed != null) blocks.add(parsed);
        }
      }
    }
    final rawExprs = json['expressions'] ?? metaMap['expressions'];
    final expressions = <ExpressionPayload>[];
    if (rawExprs is List<dynamic>) {
      for (final item in rawExprs) {
        if (item is Map<String, dynamic>) {
          expressions.add(ExpressionPayload.fromJson(item));
        }
      }
    }
    final rawTools = json['toolSummary'] ?? metaMap['toolSummary'];
    final toolSummary = <ToolSummaryItem>[];
    if (rawTools is List<dynamic>) {
      for (final item in rawTools) {
        if (item is Map<String, dynamic>) {
          toolSummary.add(ToolSummaryItem.fromJson(item));
        }
      }
    }
    final rawJournalSteps = json['journalSteps'] ?? metaMap['journalSteps'];
    final journalSteps = <TurnJournalStep>[];
    if (rawJournalSteps is List<dynamic>) {
      for (final item in rawJournalSteps) {
        if (item is Map<String, dynamic>) {
          journalSteps.add(TurnJournalStep.fromJson(item));
        }
      }
    }
    final rawAttachments = json['attachments'] ?? metaMap['attachments'];
    final attachments = <String>[];
    if (rawAttachments is List<dynamic>) {
      for (final a in rawAttachments) {
        if (a is String && a.isNotEmpty) {
          attachments.add(a);
        } else if (a is Map<String, dynamic> && a['hash'] is String) {
          attachments.add(a['hash'] as String);
        }
      }
    }
    final rawShares = json['shares'] ?? metaMap['shares'];
    final shares = <ShareCardItem>[];
    if (rawShares is List<dynamic>) {
      for (final item in rawShares) {
        if (item is Map<String, dynamic>) {
          shares.add(ShareCardItem.fromJson(item));
        }
      }
    }
    final rawDeskCards = json['deskCards'] ?? metaMap['deskCards'];
    final deskCards = <DeskCardItem>[];
    if (rawDeskCards is List<dynamic>) {
      for (final item in rawDeskCards) {
        if (item is Map<String, dynamic>) {
          deskCards.add(DeskCardItem.fromJson(item));
        }
      }
    }
    final rawMusicHandovers =
        json['musicHandovers'] ?? metaMap['musicHandovers'];
    final musicHandovers = <MusicHandoverView>[];
    if (rawMusicHandovers is List<dynamic>) {
      for (final item in rawMusicHandovers) {
        if (item is Map<String, dynamic>) {
          final parsed = MusicHandoverView.fromJson(item);
          if (parsed.id.isNotEmpty && parsed.trackId.isNotEmpty) {
            musicHandovers.add(parsed);
          }
        }
      }
    }
    final rawDrawerRequests =
        json['drawerRequests'] ?? metaMap['drawerRequests'];
    final drawerRequests = <DrawerAccessRequestItem>[];
    if (rawDrawerRequests is List<dynamic>) {
      for (final item in rawDrawerRequests) {
        if (item is Map<String, dynamic>) {
          final parsed = DrawerAccessRequestItem.fromJson(item);
          if (parsed.id.isNotEmpty) {
            drawerRequests.add(parsed);
          }
        }
      }
    }
    final rawScheduleCards = json['scheduleCards'] ?? metaMap['scheduleCards'];
    final scheduleCards = <ScheduleCardItem>[];
    if (rawScheduleCards is List<dynamic>) {
      for (final item in rawScheduleCards) {
        if (item is Map<String, dynamic>) {
          final parsed = ScheduleCardItem.fromJson(item);
          if (parsed.kind.isNotEmpty) {
            scheduleCards.add(parsed);
          }
        }
      }
    }
    final rawCinemaProposals =
        json['cinemaProposals'] ?? metaMap['cinemaProposals'];
    final cinemaProposals = <CinemaCharacterProposal>[];
    if (rawCinemaProposals is List<dynamic>) {
      for (final item in rawCinemaProposals) {
        if (item is Map<String, dynamic>) {
          final parsed = CinemaCharacterProposal.fromJson(item);
          if (parsed.id.isNotEmpty) {
            cinemaProposals.add(parsed);
          }
        }
      }
    }
    final rawWatchInvites = json['watchInvites'] ?? metaMap['watchInvites'];
    final watchInvites = <WatchInviteCardItem>[];
    if (rawWatchInvites is List<dynamic>) {
      for (final item in rawWatchInvites) {
        if (item is Map<String, dynamic>) {
          final parsed = WatchInviteCardItem.fromJson(item);
          if (parsed.title.isNotEmpty) {
            watchInvites.add(parsed);
          }
        }
      }
    }
    final rawUserShare = json['userShare'] ?? metaMap['userShare'];
    final userShare = rawUserShare is Map<String, dynamic>
        ? UserShareCardItem.fromJson(rawUserShare)
        : null;
    final rawRecall = json['recallCount'] ?? metaMap['recallCount'];
    final rawModel = json['model'] ?? metaMap['model'];
    final rawVideoClip = json['videoClip'] ?? metaMap['videoClip'];
    final rawVoiceClip = json['voiceClip'] ?? metaMap['voiceClip'];
    final rawDigest = json['attachmentDigest'] ?? metaMap['attachmentDigest'];
    final attachmentDigest = rawDigest is String && rawDigest.trim().isNotEmpty
        ? rawDigest.trim()
        : null;
    final rawDigestStatus =
        json['attachmentDigestStatus'] ?? metaMap['attachmentDigestStatus'];
    final attachmentDigestStatus = (rawDigestStatus == 'pending' ||
            rawDigestStatus == 'done' ||
            rawDigestStatus == 'failed')
        ? rawDigestStatus as String
        : (attachmentDigest != null ? 'done' : null);
    final rawCinemaSnap = json['cinemaSnapshot'] ?? metaMap['cinemaSnapshot'];
    final cinemaSnapshot = rawCinemaSnap is Map<String, dynamic>
        ? CinemaTurnSnapshot.fromJson(rawCinemaSnap)
        : (rawCinemaSnap is Map
            ? CinemaTurnSnapshot.fromJson(
                Map<String, dynamic>.from(rawCinemaSnap),
              )
            : null);
    final rawCinemaDigest = json['cinemaDigest'] ?? metaMap['cinemaDigest'];
    final cinemaDigest = rawCinemaDigest is String && rawCinemaDigest.trim().isNotEmpty
        ? rawCinemaDigest.trim()
        : null;
    final rawCinemaDigestStatus =
        json['cinemaDigestStatus'] ?? metaMap['cinemaDigestStatus'];
    final cinemaDigestStatus = (rawCinemaDigestStatus == 'pending' ||
            rawCinemaDigestStatus == 'done' ||
            rawCinemaDigestStatus == 'failed')
        ? rawCinemaDigestStatus as String
        : (cinemaDigest != null ? 'done' : null);
    final retracted = json['retracted'] == true || json['status'] == 'retracted';
    final retractedBy = (json['retractedBy'] ?? metaMap['retractedBy']) as String?;
    final urgent = json['urgent'] == true || metaMap['urgent'] == true;
    final rawWakePhrase = json['wakePhrase'] ?? metaMap['wakePhrase'];
    final wakePhrase = rawWakePhrase is String && rawWakePhrase.trim().isNotEmpty
        ? rawWakePhrase.trim()
        : null;
    final silent = json['silent'] == true || metaMap['silent'] == true;
    final kindStr = json['kind'] as String? ?? 'chat';
    final ownTime = json['ownTime'] == true ||
        metaMap['ownTime'] == true ||
        kindStr == 'wake' ||
        kindStr == 'wake_trigger';
    final rawWakeCats = json['wakeCategories'] ?? metaMap['wakeCategories'];
    final wakeCategories = rawWakeCats is List<dynamic>
        ? rawWakeCats
            .whereType<String>()
            .map((e) => e.trim())
            .where((e) => e.isNotEmpty)
            .toList(growable: false)
        : const <String>[];
    StickerView? resolvedSticker =
        rawSticker is Map<String, dynamic> ? StickerView.fromJson(rawSticker) : null;
    if (resolvedSticker == null) {
      for (var i = expressions.length - 1; i >= 0; i--) {
        if (expressions[i].sticker != null) {
          resolvedSticker = expressions[i].sticker;
          break;
        }
      }
    }
    return TimelineItem(
      id: json['id'] as String? ?? '',
      seq: (json['seq'] as num?)?.toInt() ?? 0,
      sessionId: json['sessionId'] as String? ?? '',
      turnId: json['turnId'] as String?,
      clientMessageId: json['clientMessageId'] as String?,
      groupId: json['groupId'] as String?,
      version: (json['version'] as num?)?.toInt() ?? 1,
      versionCount: (json['versionCount'] as num?)?.toInt() ?? 1,
      activity: json['activity'] as String?,
      role: json['role'] as String? ?? 'system',
      kind: kindStr,
      content: retracted ? '' : (json['content'] as String? ?? ''),
      thinking: retracted ? null : (json['thinking'] as String?),
      attachments: retracted ? const <String>[] : attachments,
      sticker: retracted ? null : resolvedSticker,
      blocks: retracted ? const <MessageBlock>[] : blocks,
      expressions: retracted ? const <ExpressionPayload>[] : expressions,
      shares: retracted ? const <ShareCardItem>[] : shares,
      deskCards: retracted ? const <DeskCardItem>[] : deskCards,
      musicHandovers: retracted ? const <MusicHandoverView>[] : musicHandovers,
      drawerRequests:
          retracted ? const <DrawerAccessRequestItem>[] : drawerRequests,
      scheduleCards: retracted ? const <ScheduleCardItem>[] : scheduleCards,
      cinemaProposals:
          retracted ? const <CinemaCharacterProposal>[] : cinemaProposals,
      watchInvites: retracted ? const <WatchInviteCardItem>[] : watchInvites,
      userShare: retracted ? null : userShare,
      toolSummary: retracted ? const <ToolSummaryItem>[] : toolSummary,
      journalSteps: retracted ? const <TurnJournalStep>[] : journalSteps,
      model: rawModel is String && rawModel.isNotEmpty ? rawModel : null,
      videoClip: retracted
          ? null
          : (rawVideoClip is Map<String, dynamic>
              ? VideoClipInfo.fromJson(rawVideoClip)
              : null),
      voiceClip: retracted
          ? null
          : (rawVoiceClip is Map<String, dynamic>
              ? VoiceClipInfo.fromJson(rawVoiceClip)
              : null),
      attachmentDigest: retracted ? null : attachmentDigest,
      attachmentDigestStatus: retracted ? null : attachmentDigestStatus,
      cinemaSnapshot: retracted ? null : cinemaSnapshot,
      cinemaDigest: retracted ? null : cinemaDigest,
      cinemaDigestStatus: retracted ? null : cinemaDigestStatus,
      recallCount: rawRecall is num ? rawRecall.toInt() : null,
      aborted: json['aborted'] == true || metaMap['aborted'] == true,
      retracted: retracted,
      retractedBy: retractedBy,
      urgent: urgent,
      openedAt: (json['openedAt'] as num?)?.toInt() ??
          (metaMap['openedAt'] as num?)?.toInt(),
      readByResident: json['readByResident'] == true,
      wakePhrase: wakePhrase,
      silent: silent,
      ownTime: ownTime,
      wakeCategories: wakeCategories,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
    );
  }

  TimelineItem copyWith({
    int? openedAt,
    bool clearOpenedAt = false,
    bool? readByResident,
    List<ShareCardItem>? shares,
    List<DrawerAccessRequestItem>? drawerRequests,
    String? attachmentDigest,
    String? attachmentDigestStatus,
    CinemaTurnSnapshot? cinemaSnapshot,
    String? cinemaDigest,
    String? cinemaDigestStatus,
  }) {
    return TimelineItem(
      id: id,
      seq: seq,
      sessionId: sessionId,
      turnId: turnId,
      clientMessageId: clientMessageId,
      groupId: groupId,
      version: version,
      versionCount: versionCount,
      activity: activity,
      role: role,
      kind: kind,
      content: content,
      thinking: thinking,
      attachments: attachments,
      sticker: sticker,
      blocks: blocks,
      expressions: expressions,
      shares: shares ?? this.shares,
      deskCards: deskCards,
      musicHandovers: musicHandovers,
      drawerRequests: drawerRequests ?? this.drawerRequests,
      scheduleCards: scheduleCards,
      cinemaProposals: cinemaProposals,
      watchInvites: watchInvites,
      userShare: userShare,
      toolSummary: toolSummary,
      journalSteps: journalSteps,
      model: model,
      videoClip: videoClip,
      voiceClip: voiceClip,
      attachmentDigest: attachmentDigest ?? this.attachmentDigest,
      attachmentDigestStatus:
          attachmentDigestStatus ?? this.attachmentDigestStatus,
      cinemaSnapshot: cinemaSnapshot ?? this.cinemaSnapshot,
      cinemaDigest: cinemaDigest ?? this.cinemaDigest,
      cinemaDigestStatus: cinemaDigestStatus ?? this.cinemaDigestStatus,
      recallCount: recallCount,
      aborted: aborted,
      retracted: retracted,
      retractedBy: retractedBy,
      urgent: urgent,
      openedAt: clearOpenedAt ? null : (openedAt ?? this.openedAt),
      readByResident: readByResident ?? this.readByResident,
      wakePhrase: wakePhrase,
      silent: silent,
      ownTime: ownTime,
      wakeCategories: wakeCategories,
      createdAt: createdAt,
    );
  }
}

@immutable
class ActiveTurnState {
  const ActiveTurnState({
    required this.turnId,
    required this.mode,
    this.thinking = '',
    this.text = '',
    this.blocks = const <MessageBlock>[],
    this.latestExpression,
    this.expressions = const <ExpressionPayload>[],
    this.tools = const <ToolProgressItem>[],
    this.journalSteps = const <TurnJournalStep>[],
  });

  final String turnId;
  final String mode;
  final String thinking;
  final String text;
  final List<MessageBlock> blocks;
  final ExpressionPayload? latestExpression;
  final List<ExpressionPayload> expressions;
  final List<ToolProgressItem> tools;
  final List<TurnJournalStep> journalSteps;

  bool get hasLiveContent =>
      thinking.isNotEmpty ||
      text.isNotEmpty ||
      blocks.isNotEmpty ||
      expressions.isNotEmpty ||
      tools.isNotEmpty ||
      journalSteps.isNotEmpty;

  factory ActiveTurnState.fromJson(Map<String, dynamic> json) {
    final blocks = <MessageBlock>[];
    final rawBlocks = json['blocks'];
    if (rawBlocks is List<dynamic>) {
      for (final entry in rawBlocks) {
        if (entry is Map<String, dynamic>) {
          final parsed = MessageBlock.fromJson(entry);
          if (parsed != null) blocks.add(parsed);
        }
      }
    }
    final expressions = <ExpressionPayload>[];
    final rawExpressions = json['expressions'];
    if (rawExpressions is List<dynamic>) {
      for (final entry in rawExpressions) {
        if (entry is Map<String, dynamic>) {
          expressions.add(ExpressionPayload.fromJson(entry));
        }
      }
    }
    final tools = <ToolProgressItem>[];
    final rawTools = json['tools'];
    if (rawTools is List<dynamic>) {
      for (final entry in rawTools) {
        if (entry is Map<String, dynamic>) {
          tools.add(ToolProgressItem.fromJson(entry));
        }
      }
    }
    final journalSteps = <TurnJournalStep>[];
    final rawSteps = json['journalSteps'];
    if (rawSteps is List<dynamic>) {
      for (final entry in rawSteps) {
        if (entry is Map<String, dynamic>) {
          final stepNum = (entry['step'] as num?)?.toInt() ?? journalSteps.length;
          final stepThinking = entry['thinking'] as String? ?? '';
          final stepTools = <ToolProgressItem>[];
          final rawStepTools = entry['tools'];
          if (rawStepTools is List<dynamic>) {
            for (final t in rawStepTools) {
              if (t is Map<String, dynamic>) {
                stepTools.add(ToolProgressItem.fromJson(t));
              }
            }
          }
          if (stepThinking.isNotEmpty || stepTools.isNotEmpty) {
            journalSteps.add(
              TurnJournalStep(
                step: stepNum,
                thinking: stepThinking,
                progressTools: List<ToolProgressItem>.unmodifiable(stepTools),
              ),
            );
          }
        }
      }
    }
    return ActiveTurnState(
      turnId: json['turnId'] as String? ?? '',
      mode: json['mode'] as String? ?? 'chat',
      thinking: json['thinking'] as String? ?? '',
      text: json['text'] as String? ?? '',
      blocks: List<MessageBlock>.unmodifiable(blocks),
      latestExpression: expressions.isNotEmpty ? expressions.last : null,
      expressions: List<ExpressionPayload>.unmodifiable(expressions),
      tools: List<ToolProgressItem>.unmodifiable(tools),
      journalSteps: List<TurnJournalStep>.unmodifiable(journalSteps),
    );
  }

  ActiveTurnState copyWith({
    String? mode,
    String? thinking,
    String? text,
    List<MessageBlock>? blocks,
    ExpressionPayload? latestExpression,
    List<ExpressionPayload>? expressions,
    List<ToolProgressItem>? tools,
    List<TurnJournalStep>? journalSteps,
  }) {
    return ActiveTurnState(
      turnId: turnId,
      mode: mode ?? this.mode,
      thinking: thinking ?? this.thinking,
      text: text ?? this.text,
      blocks: blocks ?? this.blocks,
      latestExpression: latestExpression ?? this.latestExpression,
      expressions: expressions ?? this.expressions,
      tools: tools ?? this.tools,
      journalSteps: journalSteps ?? this.journalSteps,
    );
  }
}

@immutable
class HistoryPage {
  const HistoryPage({
    required this.items,
    required this.hasMore,
    required this.latestEventSeq,
    this.nextBefore,
    this.activeSessionId,
    this.activeTurnId,
    this.activeTurn,
    this.pendingAskUser,
    this.latestStreamSeq,
    this.rolloverInProgress = false,
    this.identity,
    this.contextUsage,
  });

  final List<TimelineItem> items;
  final bool hasMore;
  final String? nextBefore;
  final int latestEventSeq;
  final String? activeSessionId;
  final String? activeTurnId;
  final ActiveTurnState? activeTurn;
  final PendingAskUser? pendingAskUser;
  final int? latestStreamSeq;
  final bool rolloverInProgress;
  final IdentityInfo? identity;
  final ContextUsageInfo? contextUsage;

  factory HistoryPage.fromJson(Map<String, dynamic> json) {
    final rawItems = json['items'];
    final items = <TimelineItem>[];
    if (rawItems is List<dynamic>) {
      for (final entry in rawItems) {
        if (entry is Map<String, dynamic>) {
          items.add(TimelineItem.fromJson(entry));
        }
      }
    }
    final rawUsage = json['contextUsage'];
    final rawIdentity = json['identity'];
    final rawActiveTurn = json['activeTurn'];
    final parsedActiveTurn = rawActiveTurn is Map<String, dynamic>
        ? ActiveTurnState.fromJson(rawActiveTurn)
        : null;
    final validActiveTurn =
        parsedActiveTurn != null && parsedActiveTurn.turnId.isNotEmpty
            ? parsedActiveTurn
            : null;
    final rawPendingAsk = json['pendingAskUser'];
    final parsedPendingAsk = rawPendingAsk is Map<dynamic, dynamic>
        ? PendingAskUser.fromJson(Map<String, dynamic>.from(rawPendingAsk))
        : null;
    final validPendingAsk =
        parsedPendingAsk != null && parsedPendingAsk.askId.isNotEmpty
            ? parsedPendingAsk
            : null;
    return HistoryPage(
      items: items,
      hasMore: json['hasMore'] == true,
      nextBefore: json['nextBefore'] as String?,
      latestEventSeq: (json['latestEventSeq'] as num?)?.toInt() ?? 0,
      activeSessionId: json['activeSessionId'] as String?,
      activeTurnId: json['activeTurnId'] as String? ?? validActiveTurn?.turnId,
      activeTurn: validActiveTurn,
      pendingAskUser: validPendingAsk,
      latestStreamSeq: (json['latestStreamSeq'] as num?)?.toInt(),
      rolloverInProgress: json['rolloverInProgress'] == true,
      identity: rawIdentity is Map<String, dynamic>
          ? IdentityInfo.fromJson(rawIdentity)
          : null,
      contextUsage: rawUsage is Map<String, dynamic>
          ? ContextUsageInfo.fromJson(rawUsage)
          : null,
    );
  }
}

@immutable
class SendMessageResult {
  const SendMessageResult({
    required this.message,
    required this.deliveredAs,
    this.turnId,
    this.deferredByDnd = false,
  });

  final TimelineItem message;
  final String deliveredAs;
  final String? turnId;
  final bool deferredByDnd;

  factory SendMessageResult.fromJson(Map<String, dynamic> json) {
    return SendMessageResult(
      message: TimelineItem.fromJson(
        (json['message'] as Map<String, dynamic>?) ?? const <String, dynamic>{},
      ),
      deliveredAs: json['deliveredAs'] as String? ?? 'chat',
      turnId: json['turnId'] as String?,
      deferredByDnd: json['deferredByDnd'] == true,
    );
  }
}

@immutable
class RecallTraceItem {
  const RecallTraceItem({
    required this.cardPath,
    required this.title,
    required this.track,
    required this.finalScore,
    this.semScore = 0.0,
    this.kwScore = 0.0,
    this.rerankScore,
    this.excerpt = '',
    this.fullContent,
    this.feedback,
  });

  final String cardPath;
  final String title;
  final String track;
  final double finalScore;
  final double semScore;
  final double kwScore;
  final double? rerankScore;
  final String excerpt;
  final String? fullContent;
  final String? feedback;

  bool get isVerbatim =>
      track == 'verbatim_event' || cardPath.startsWith('verbatim:#');

  factory RecallTraceItem.fromJson(Map<String, dynamic> json) {
    return RecallTraceItem(
      cardPath: json['cardPath'] as String? ?? '',
      title: json['title'] as String? ?? '',
      track: json['track'] as String? ?? 'cross_vector',
      finalScore: (json['finalScore'] as num?)?.toDouble() ?? 0.0,
      semScore: (json['semScore'] as num?)?.toDouble() ?? 0.0,
      kwScore: (json['kwScore'] as num?)?.toDouble() ?? 0.0,
      rerankScore: (json['rerankScore'] as num?)?.toDouble(),
      excerpt: json['excerpt'] as String? ?? '',
      fullContent: json['fullContent'] as String?,
      feedback: json['feedback'] as String?,
    );
  }

  RecallTraceItem copyWith({String? feedback}) {
    return RecallTraceItem(
      cardPath: cardPath,
      title: title,
      track: track,
      finalScore: finalScore,
      semScore: semScore,
      kwScore: kwScore,
      rerankScore: rerankScore,
      excerpt: excerpt,
      fullContent: fullContent,
      feedback: feedback ?? this.feedback,
    );
  }
}

@immutable
class TurnRecallLogView {
  const TurnRecallLogView({
    required this.outcome,
    this.gateScore,
    this.recalledCount = 0,
    this.topCandidatesCount = 0,
  });

  final String outcome;
  final double? gateScore;
  final int recalledCount;
  final int topCandidatesCount;

  factory TurnRecallLogView.fromJson(Map<String, dynamic> json) {
    final rawCandidates = json['topCandidates'];
    return TurnRecallLogView(
      outcome: json['outcome'] as String? ?? '',
      gateScore: (json['gateScore'] as num?)?.toDouble(),
      recalledCount: (json['recalledCount'] as num?)?.toInt() ?? 0,
      topCandidatesCount: rawCandidates is List ? rawCandidates.length : 0,
    );
  }
}

@immutable
class TurnRecallSnapshot {
  const TurnRecallSnapshot({
    required this.items,
    this.log,
  });

  final List<RecallTraceItem> items;
  final TurnRecallLogView? log;
}

@immutable
class ModelMetadataOverrideView {
  const ModelMetadataOverrideView({
    this.contextWindow,
    this.maxTokens,
    this.inputModalities,
    this.outputModalities,
    this.reasoning,
    this.toolCall,
  });

  final int? contextWindow;
  final int? maxTokens;
  final List<String>? inputModalities;
  final List<String>? outputModalities;
  final bool? reasoning;
  final bool? toolCall;

  factory ModelMetadataOverrideView.fromJson(Map<String, dynamic> json) {
    List<String>? parseList(Object? raw) => raw is List<dynamic>
        ? raw.whereType<String>().toList(growable: false)
        : null;
    return ModelMetadataOverrideView(
      contextWindow: (json['contextWindow'] as num?)?.toInt(),
      maxTokens: (json['maxTokens'] as num?)?.toInt(),
      inputModalities: parseList(json['inputModalities']),
      outputModalities: parseList(json['outputModalities']),
      reasoning: json['reasoning'] is bool ? json['reasoning'] as bool : null,
      toolCall: json['toolCall'] is bool ? json['toolCall'] as bool : null,
    );
  }

  Map<String, dynamic> toJson() => {
        if (contextWindow != null) 'contextWindow': contextWindow,
        if (maxTokens != null) 'maxTokens': maxTokens,
        if (inputModalities != null) 'inputModalities': inputModalities,
        if (outputModalities != null) 'outputModalities': outputModalities,
        if (reasoning != null) 'reasoning': reasoning,
        if (toolCall != null) 'toolCall': toolCall,
      };
}

@immutable
class ProviderSettingsView {
  const ProviderSettingsView({
    required this.id,
    required this.kind,
    required this.authMode,
    required this.authStatus,
    this.baseUrl,
    this.vertexProject,
    this.vertexLocation,
    this.models = const <String>[],
    this.modelOverrides = const <String, ModelMetadataOverrideView>{},
  });

  final String id;
  final String kind;
  final String authMode;
  final String authStatus;
  final String? baseUrl;
  final String? vertexProject;
  final String? vertexLocation;
  final List<String> models;
  final Map<String, ModelMetadataOverrideView> modelOverrides;

  factory ProviderSettingsView.fromJson(String id, Map<String, dynamic> json) {
    final rawModels = json['models'];
    final rawOverrides = json['modelOverrides'];
    final overrides = <String, ModelMetadataOverrideView>{};
    if (rawOverrides is Map<String, dynamic>) {
      for (final e in rawOverrides.entries) {
        if (e.value is Map<String, dynamic>) {
          overrides[e.key] = ModelMetadataOverrideView.fromJson(
            e.value as Map<String, dynamic>,
          );
        }
      }
    }
    return ProviderSettingsView(
      id: id,
      kind: json['kind'] as String? ?? 'openai',
      authMode: json['authMode'] as String? ?? 'api_key',
      authStatus: json['authStatus'] as String? ?? 'unset',
      baseUrl: json['baseUrl'] as String?,
      vertexProject: json['vertexProject'] as String?,
      vertexLocation: json['vertexLocation'] as String?,
      models: rawModels is List<dynamic>
          ? rawModels.whereType<String>().toList(growable: false)
          : const <String>[],
      modelOverrides: overrides,
    );
  }
}

@immutable
class ModalityCapabilityView {
  const ModalityCapabilityView({
    required this.status,
    required this.source,
    this.verdict,
    this.verifiedFormats = const <String>[],
    this.reason,
    this.probedAt,
  });

  /// supported / unsupported / unknown
  final String status;

  /// code_limit / override / probe / catalog / heuristic
  final String source;

  /// pass / protocol_rejected / silently_dropped / transient_error / inconclusive
  final String? verdict;
  final List<String> verifiedFormats;
  final String? reason;
  final int? probedAt;

  bool get isSupported => status == 'supported';
  bool get isUnsupported => status == 'unsupported';
  bool get isCodeLimited => source == 'code_limit';
  bool get isProbed => source == 'probe';
  bool get isOverridden => source == 'override';

  factory ModalityCapabilityView.fromJson(Map<String, dynamic> json) {
    final rawFormats = json['verifiedFormats'];
    final formats = rawFormats is List<dynamic>
        ? rawFormats.whereType<String>().toList(growable: false)
        : const <String>[];
    return ModalityCapabilityView(
      status: json['status'] as String? ?? 'unknown',
      source: json['source'] as String? ?? 'heuristic',
      verdict: json['verdict'] as String?,
      verifiedFormats: formats,
      reason: (json['reason'] ?? json['detail']) as String?,
      probedAt: (json['probedAt'] as num?)?.toInt(),
    );
  }
}

@immutable
class ResolvedCapabilitiesView {
  const ResolvedCapabilitiesView({
    required this.providerId,
    required this.modelId,
    required this.api,
    required this.image,
    required this.audio,
    required this.video,
    this.toolCall = 'unknown',
    this.reasoning = false,
  });

  final String providerId;
  final String modelId;
  final String api;
  final ModalityCapabilityView image;
  final ModalityCapabilityView audio;
  final ModalityCapabilityView video;
  final String toolCall;
  final bool reasoning;

  ModalityCapabilityView modality(String key) {
    switch (key) {
      case 'image':
        return image;
      case 'audio':
        return audio;
      case 'video':
        return video;
      default:
        return const ModalityCapabilityView(status: 'unknown', source: 'heuristic');
    }
  }

  factory ResolvedCapabilitiesView.fromJson(Map<String, dynamic> json) {
    ModalityCapabilityView parseMod(Object? raw) {
      if (raw is Map<String, dynamic>) {
        return ModalityCapabilityView.fromJson(raw);
      }
      if (raw is Map) {
        return ModalityCapabilityView.fromJson(Map<String, dynamic>.from(raw));
      }
      return const ModalityCapabilityView(status: 'unknown', source: 'heuristic');
    }

    return ResolvedCapabilitiesView(
      providerId: json['providerId'] as String? ?? '',
      modelId: json['modelId'] as String? ?? '',
      api: json['api'] as String? ?? '',
      image: parseMod(json['image']),
      audio: parseMod(json['audio']),
      video: parseMod(json['video']),
      toolCall: json['toolCall'] as String? ?? 'unknown',
      reasoning: json['reasoning'] == true,
    );
  }
}

@immutable
class ProbeCapabilityResult {
  const ProbeCapabilityResult({
    required this.status,
    this.source,
    this.verdict,
    this.verifiedFormats = const <String>[],
    this.latencyMs,
    this.detail,
    this.probedAt,
    this.cached = false,
  });

  final String status;
  final String? source;
  final String? verdict;
  final List<String> verifiedFormats;
  final int? latencyMs;
  final String? detail;
  final int? probedAt;
  final bool cached;

  ModalityCapabilityView toModalityView() => ModalityCapabilityView(
        status: status,
        source: source ?? 'probe',
        verdict: verdict,
        verifiedFormats: verifiedFormats,
        reason: detail,
        probedAt: probedAt,
      );

  factory ProbeCapabilityResult.fromJson(Map<String, dynamic> json) {
    final rawFormats = json['verifiedFormats'];
    final formats = rawFormats is List<dynamic>
        ? rawFormats.whereType<String>().toList(growable: false)
        : const <String>[];
    return ProbeCapabilityResult(
      status: json['status'] as String? ?? 'unknown',
      source: json['source'] as String?,
      verdict: json['verdict'] as String?,
      verifiedFormats: formats,
      latencyMs: (json['latencyMs'] as num?)?.toInt(),
      detail: (json['detail'] ?? json['reason']) as String?,
      probedAt: (json['probedAt'] as num?)?.toInt(),
      cached: json['cached'] == true,
    );
  }
}

@immutable
class DiscoveredModelView {
  const DiscoveredModelView({
    required this.id,
    required this.name,
    required this.provider,
    this.contextWindow,
    this.maxTokens,
    this.inputModalities = const <String>['text'],
    this.outputModalities = const <String>['text'],
    this.reasoning = false,
    this.toolCall = true,
    this.source,
    this.resolvedCapabilities,
  });

  final String id;
  final String name;
  final String provider;
  final int? contextWindow;
  final int? maxTokens;
  final List<String> inputModalities;
  final List<String> outputModalities;
  final bool reasoning;
  final bool toolCall;
  final String? source;
  final ResolvedCapabilitiesView? resolvedCapabilities;

  factory DiscoveredModelView.fromJson(Map<String, dynamic> json) {
    List<String> parseList(Object? raw, List<String> fallback) {
      if (raw is! List<dynamic>) return fallback;
      final out = raw.whereType<String>().toList(growable: false);
      return out.isNotEmpty ? out : fallback;
    }

    ResolvedCapabilitiesView? parsedCaps;
    final rawCaps = json['resolvedCapabilities'];
    if (rawCaps is Map<String, dynamic>) {
      parsedCaps = ResolvedCapabilitiesView.fromJson(rawCaps);
    } else if (rawCaps is Map) {
      parsedCaps = ResolvedCapabilitiesView.fromJson(Map<String, dynamic>.from(rawCaps));
    }

    return DiscoveredModelView(
      id: json['id'] as String? ?? '',
      name: json['name'] as String? ?? (json['id'] as String? ?? ''),
      provider: json['provider'] as String? ?? '',
      contextWindow: (json['contextWindow'] as num?)?.toInt(),
      maxTokens: (json['maxTokens'] as num?)?.toInt(),
      inputModalities: parseList(json['inputModalities'], const <String>['text']),
      outputModalities: parseList(json['outputModalities'], const <String>['text']),
      reasoning: json['reasoning'] == true,
      toolCall: json['toolCall'] != false,
      source: json['source'] as String?,
      resolvedCapabilities: parsedCaps,
    );
  }
}

@immutable
class ToolCatalogItemView {
  const ToolCatalogItemView({
    required this.name,
    required this.tier,
    required this.category,
    required this.security,
    required this.description,
    required this.locked,
    required this.enabled,
  });

  final String name;
  final int tier;
  final String category;
  final String security;
  final String description;
  final bool locked;
  final bool enabled;

  factory ToolCatalogItemView.fromJson(Map<String, dynamic> json) {
    return ToolCatalogItemView(
      name: json['name'] as String? ?? '',
      tier: (json['tier'] as num?)?.toInt() ?? 3,
      category: json['category'] as String? ?? '其他工具',
      security: json['security'] as String? ?? 'auto',
      description: json['description'] as String? ?? '',
      locked: json['locked'] == true,
      enabled: json['enabled'] != false,
    );
  }
}

@immutable
class SystemInfoView {
  const SystemInfoView({
    required this.version,
    this.dataDir,
    this.configPath,
    this.memoryDir,
    this.catalogUpdatedAt,
    this.catalogModelCount,
  });

  final String version;
  final String? dataDir;
  final String? configPath;
  final String? memoryDir;
  final int? catalogUpdatedAt;
  final int? catalogModelCount;

  factory SystemInfoView.fromJson(Map<String, dynamic> json) {
    return SystemInfoView(
      version: json['version'] as String? ?? '0.1.0',
      dataDir: json['dataDir'] as String?,
      configPath: json['configPath'] as String?,
      memoryDir: json['memoryDir'] as String?,
      catalogUpdatedAt: (json['catalogUpdatedAt'] as num?)?.toInt(),
      catalogModelCount: (json['catalogModelCount'] as num?)?.toInt(),
    );
  }
}

@immutable
class ModelCatalogSyncResult {
  const ModelCatalogSyncResult({
    required this.ok,
    required this.count,
    required this.updatedAt,
    this.error,
  });

  final bool ok;
  final int count;
  final int updatedAt;
  final String? error;

  factory ModelCatalogSyncResult.fromJson(Map<String, dynamic> json) {
    return ModelCatalogSyncResult(
      ok: json['ok'] == true,
      count: (json['count'] as num?)?.toInt() ?? 0,
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
      error: json['error'] as String?,
    );
  }
}

@immutable
class ModelSlotView {
  const ModelSlotView({required this.provider, required this.model});

  final String provider;
  final String model;

  factory ModelSlotView.fromJson(Map<String, dynamic> json) {
    return ModelSlotView(
      provider: json['provider'] as String? ?? '',
      model: json['model'] as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {'provider': provider, 'model': model};
}

@immutable
class ResidentDailyItemView {
  const ResidentDailyItemView({required this.at, this.note});

  final String at;
  final String? note;

  factory ResidentDailyItemView.fromJson(Map<String, dynamic> json) {
    final rawNote = json['note'] as String?;
    return ResidentDailyItemView(
      at: json['at'] as String? ?? '',
      note: rawNote != null && rawNote.trim().isNotEmpty ? rawNote.trim() : null,
    );
  }
}

@immutable
class ResidentAlarmItemView {
  const ResidentAlarmItemView({
    required this.id,
    required this.at,
    required this.atText,
    required this.note,
  });

  final String id;
  final int at;
  final String atText;
  final String note;

  factory ResidentAlarmItemView.fromJson(Map<String, dynamic> json) {
    return ResidentAlarmItemView(
      id: json['id'] as String? ?? '',
      at: (json['at'] as num?)?.toInt() ?? 0,
      atText: json['atText'] as String? ?? '',
      note: json['note'] as String? ?? '',
    );
  }
}

@immutable
class ResidentDndRuleView {
  const ResidentDndRuleView({
    required this.from,
    required this.to,
    this.exceptUrgent,
    this.note,
  });

  final String from;
  final String to;
  final bool? exceptUrgent;
  final String? note;

  factory ResidentDndRuleView.fromJson(Map<String, dynamic> json) {
    final when = json['when'] is Map ? Map<String, dynamic>.from(json['when'] as Map) : const <String, dynamic>{};
    final time = when['time'] is Map ? Map<String, dynamic>.from(when['time'] as Map) : const <String, dynamic>{};
    final except = json['except'] is Map ? Map<String, dynamic>.from(json['except'] as Map) : null;
    final rawNote = json['note'] as String?;
    return ResidentDndRuleView(
      from: time['from'] as String? ?? '',
      to: time['to'] as String? ?? '',
      exceptUrgent: except?['urgent'] is bool ? except!['urgent'] as bool : null,
      note: rawNote != null && rawNote.trim().isNotEmpty ? rawNote.trim() : null,
    );
  }
}

@immutable
class ResidentTriggerRuleView {
  const ResidentTriggerRuleView({
    required this.id,
    required this.on,
    required this.note,
    this.cooldownMin = 180,
    this.once = false,
    this.betweenFrom,
    this.betweenTo,
    this.matchValue,
    this.matchMinMinutes,
    this.matchFromBusyMin,
    this.matchCategory,
    this.matchWeatherKinds = const <String>[],
    this.lastFiredAt,
  });

  final String id;
  final String on;
  final String note;
  final int cooldownMin;
  final bool once;
  final String? betweenFrom;
  final String? betweenTo;
  final String? matchValue;
  final int? matchMinMinutes;
  final int? matchFromBusyMin;
  final String? matchCategory;
  final List<String> matchWeatherKinds;
  final int? lastFiredAt;

  String get conditionSummary {
    final parts = <String>[];
    if (matchValue != null && matchValue!.isNotEmpty) parts.add(matchValue!);
    if (matchMinMinutes != null) parts.add('≥${matchMinMinutes}m');
    if (matchFromBusyMin != null) parts.add('忙满${matchFromBusyMin}m');
    if (matchCategory != null && matchCategory!.isNotEmpty) parts.add(matchCategory!);
    if (matchWeatherKinds.isNotEmpty) parts.add(matchWeatherKinds.join('/'));
    if (betweenFrom != null && betweenTo != null) parts.add('$betweenFrom–$betweenTo');
    parts.add(once ? '一次性' : '冷却${cooldownMin}m');
    return parts.join(' · ');
  }

  factory ResidentTriggerRuleView.fromJson(Map<String, dynamic> json) {
    final match = json['match'] is Map
        ? Map<String, dynamic>.from(json['match'] as Map)
        : const <String, dynamic>{};
    final between = json['between'] is Map
        ? Map<String, dynamic>.from(json['between'] as Map)
        : null;
    final rawKinds = match['weatherKinds'];
    return ResidentTriggerRuleView(
      id: json['id'] as String? ?? '',
      on: json['on'] as String? ?? '',
      note: json['note'] as String? ?? '',
      cooldownMin: (json['cooldownMin'] as num?)?.toInt() ?? 180,
      once: json['once'] == true,
      betweenFrom: between?['from'] as String?,
      betweenTo: between?['to'] as String?,
      matchValue: match['value'] as String?,
      matchMinMinutes: (match['minMinutes'] as num?)?.toInt(),
      matchFromBusyMin: (match['fromBusyMin'] as num?)?.toInt(),
      matchCategory: match['category'] as String?,
      matchWeatherKinds: rawKinds is List
          ? rawKinds.whereType<String>().toList(growable: false)
          : const <String>[],
      lastFiredAt: (json['lastFiredAt'] as num?)?.toInt(),
    );
  }
}

@immutable
class ResidentScheduleView {
  const ResidentScheduleView({
    this.hasSchedule = false,
    this.daily = const [],
    this.alarms = const [],
    this.dnd = const [],
    this.triggers = const [],
    this.why,
    this.updatedAt,
    this.nextWakeBy,
    this.nextWakeText,
    this.nextWakeNote,
    this.budgetUsed = 0,
    this.budgetLimit = 5,
    this.inDnd = false,
    this.dndPendingCount = 0,
  });

  final bool hasSchedule;
  final List<ResidentDailyItemView> daily;
  final List<ResidentAlarmItemView> alarms;
  final List<ResidentDndRuleView> dnd;
  final List<ResidentTriggerRuleView> triggers;
  final String? why;
  final int? updatedAt;
  final String? nextWakeBy;
  final String? nextWakeText;
  final String? nextWakeNote;
  final int budgetUsed;
  final int budgetLimit;
  final bool inDnd;
  final int dndPendingCount;

  factory ResidentScheduleView.fromJson(Map<String, dynamic> json) {
    final rawSched = json['schedule'];
    final sched = rawSched is Map ? Map<String, dynamic>.from(rawSched) : null;
    final daily = (sched?['daily'] is List)
        ? (sched!['daily'] as List)
              .whereType<Map<dynamic, dynamic>>()
              .map((e) => ResidentDailyItemView.fromJson(Map<String, dynamic>.from(e)))
              .toList(growable: false)
        : const <ResidentDailyItemView>[];
    final alarms = (sched?['alarms'] is List)
        ? (sched!['alarms'] as List)
              .whereType<Map<dynamic, dynamic>>()
              .map((e) => ResidentAlarmItemView.fromJson(Map<String, dynamic>.from(e)))
              .toList(growable: false)
        : const <ResidentAlarmItemView>[];
    final dnd = (sched?['dnd'] is List)
        ? (sched!['dnd'] as List)
              .whereType<Map<dynamic, dynamic>>()
              .map((e) => ResidentDndRuleView.fromJson(Map<String, dynamic>.from(e)))
              .toList(growable: false)
        : const <ResidentDndRuleView>[];
    final triggers = (sched?['triggers'] is List)
        ? (sched!['triggers'] as List)
              .whereType<Map<dynamic, dynamic>>()
              .map((e) => ResidentTriggerRuleView.fromJson(Map<String, dynamic>.from(e)))
              .toList(growable: false)
        : const <ResidentTriggerRuleView>[];
    final next = json['nextWake'] is Map ? Map<String, dynamic>.from(json['nextWake'] as Map) : null;
    final budget = json['budget'] is Map ? Map<String, dynamic>.from(json['budget'] as Map) : const <String, dynamic>{};
    return ResidentScheduleView(
      hasSchedule: sched != null,
      daily: daily,
      alarms: alarms,
      dnd: dnd,
      triggers: triggers,
      why: json['why'] as String?,
      updatedAt: (json['updatedAt'] as num?)?.toInt(),
      nextWakeBy: next?['by'] as String?,
      nextWakeText: next?['dueText'] as String?,
      nextWakeNote: next?['note'] as String?,
      budgetUsed: (budget['used'] as num?)?.toInt() ?? 0,
      budgetLimit: (budget['limit'] as num?)?.toInt() ?? 5,
      inDnd: json['inDnd'] == true,
      dndPendingCount: (json['dndPendingCount'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class CircadianSettings {
  const CircadianSettings({
    this.sleepStart = '23:30',
    this.sleepEnd = '07:30',
    this.heartbeatIntervalMin = 30,
    this.proactiveEnabled = true,
    this.dailyWakeBudget = 5,
    this.proactiveMinGapMin = 240,
    this.proactiveCooldownMin = 180,
  });

  final String sleepStart;
  final String sleepEnd;
  final int heartbeatIntervalMin;
  final bool proactiveEnabled;
  final int dailyWakeBudget;
  final int proactiveMinGapMin;
  final int proactiveCooldownMin;

  factory CircadianSettings.fromJson(Map<String, dynamic> json) {
    return CircadianSettings(
      sleepStart: json['sleepStart'] as String? ?? '23:30',
      sleepEnd: json['sleepEnd'] as String? ?? '07:30',
      heartbeatIntervalMin: (json['heartbeatIntervalMin'] as num?)?.toInt() ?? 30,
      proactiveEnabled: json['proactiveEnabled'] != false,
      dailyWakeBudget: (json['dailyWakeBudget'] as num?)?.toInt() ?? 5,
      proactiveMinGapMin: (json['proactiveMinGapMin'] as num?)?.toInt() ?? 240,
      proactiveCooldownMin: (json['proactiveCooldownMin'] as num?)?.toInt() ?? 180,
    );
  }
}

@immutable
class PulseSettings {
  const PulseSettings({
    this.mode = 'off',
    this.intervalMin = 30,
    this.minCooldownMin = 120,
    this.threshold = 0.65,
    this.timeoutMs = 3000,
    this.logEnabled = true,
  });

  final String mode;
  final int intervalMin;
  final int minCooldownMin;
  final double threshold;
  final int timeoutMs;
  final bool logEnabled;

  factory PulseSettings.fromJson(Map<String, dynamic> json) {
    final rawMode = json['mode'] as String?;
    final mode = (rawMode == 'off' || rawMode == 'shadow' || rawMode == 'active')
        ? rawMode!
        : 'off';
    return PulseSettings(
      mode: mode,
      intervalMin: (json['intervalMin'] as num?)?.toInt() ?? 30,
      minCooldownMin: (json['minCooldownMin'] as num?)?.toInt() ?? 120,
      threshold: (json['threshold'] as num?)?.toDouble() ?? 0.65,
      timeoutMs: (json['timeoutMs'] as num?)?.toInt() ?? 3000,
      logEnabled: json['logEnabled'] != false,
    );
  }
}

@immutable
class PerceptionSettings {
  const PerceptionSettings({
    this.enabled = false,
    this.deskEnabled = false,
    this.deskLocalFallback = true,
    this.deskPollIntervalSec = 60,
    this.deskIdleThresholdMin = 5,
    this.deskStreakGraceMin = 10,
    this.deskAppCategories = const <String, String>{},
    this.placeEnabled = false,
    this.phoneEnabled = false,
    this.weatherEnabled = false,
    this.weatherCity = '',
    this.weatherLatitude,
    this.weatherLongitude,
    this.weatherPollIntervalMin = 45,
    this.weatherTempSwingThresholdC = 6,
    this.musicEnabled = false,
    this.musicIncludeTrackInfo = true,
    this.routineEnabled = false,
    this.ambientEnabled = false,
    this.ambientRegion = 'CN',
    this.ambientAutoSyncTimezone = false,
    this.presenceEnabled = false,
    this.housePresenceEnabled = false,
    this.calendarBusyEnabled = false,
    this.habitEnabled = false,
    this.habitWorkdayWindowDays = 21,
    this.habitOffdayWindowDays = 56,
    this.logEnabled = true,
  });

  final bool enabled;
  final bool deskEnabled;
  final bool deskLocalFallback;
  final int deskPollIntervalSec;
  final int deskIdleThresholdMin;
  final int deskStreakGraceMin;
  final Map<String, String> deskAppCategories;
  final bool placeEnabled;
  final bool phoneEnabled;
  final bool weatherEnabled;
  final String weatherCity;
  final double? weatherLatitude;
  final double? weatherLongitude;
  final int weatherPollIntervalMin;
  final int weatherTempSwingThresholdC;
  final bool musicEnabled;
  final bool musicIncludeTrackInfo;
  final bool routineEnabled;
  final bool ambientEnabled;
  final String ambientRegion;
  final bool ambientAutoSyncTimezone;
  final bool presenceEnabled;
  final bool housePresenceEnabled;
  final bool calendarBusyEnabled;
  final bool habitEnabled;
  final int habitWorkdayWindowDays;
  final int habitOffdayWindowDays;
  final bool logEnabled;

  int get activeSourceCount {
    if (!enabled) return 0;
    var count = 0;
    if (deskEnabled) count += 1;
    if (placeEnabled) count += 1;
    if (phoneEnabled) count += 1;
    if (weatherEnabled) count += 1;
    if (musicEnabled) count += 1;
    if (routineEnabled) count += 1;
    if (ambientEnabled) count += 1;
    if (presenceEnabled) count += 1;
    if (calendarBusyEnabled) count += 1;
    if (habitEnabled) count += 1;
    return count;
  }

  factory PerceptionSettings.fromJson(Map<String, dynamic> json) {
    final desk = json['desk'] is Map
        ? Map<String, dynamic>.from(json['desk'] as Map)
        : const <String, dynamic>{};
    final place = json['place'] is Map
        ? Map<String, dynamic>.from(json['place'] as Map)
        : const <String, dynamic>{};
    final phone = json['phone'] is Map
        ? Map<String, dynamic>.from(json['phone'] as Map)
        : const <String, dynamic>{};
    final weather = json['weather'] is Map
        ? Map<String, dynamic>.from(json['weather'] as Map)
        : const <String, dynamic>{};
    final music = json['music'] is Map
        ? Map<String, dynamic>.from(json['music'] as Map)
        : const <String, dynamic>{};
    final routine = json['routine'] is Map
        ? Map<String, dynamic>.from(json['routine'] as Map)
        : const <String, dynamic>{};
    final ambient = json['ambient'] is Map
        ? Map<String, dynamic>.from(json['ambient'] as Map)
        : const <String, dynamic>{};
    final presence = json['presence'] is Map
        ? Map<String, dynamic>.from(json['presence'] as Map)
        : const <String, dynamic>{};
    final housePresence = json['housePresence'] is Map
        ? Map<String, dynamic>.from(json['housePresence'] as Map)
        : const <String, dynamic>{};
    final calendarBusy = json['calendarBusy'] is Map
        ? Map<String, dynamic>.from(json['calendarBusy'] as Map)
        : const <String, dynamic>{};
    final habit = json['habit'] is Map
        ? Map<String, dynamic>.from(json['habit'] as Map)
        : const <String, dynamic>{};
    final rawRegion = (ambient['region'] as String? ?? 'CN').trim().toUpperCase();
    final rawAppCats = desk['appCategories'];
    final deskAppCategories = <String, String>{};
    if (rawAppCats is Map) {
      for (final e in rawAppCats.entries) {
        final k = e.key is String ? (e.key as String).trim() : '';
        final v = e.value is String ? (e.value as String).trim().toLowerCase() : '';
        if (k.isNotEmpty && v.isNotEmpty) {
          deskAppCategories[k] = v;
        }
      }
    }
    return PerceptionSettings(
      enabled: json['enabled'] == true,
      deskEnabled: desk['enabled'] == true,
      deskLocalFallback: desk['localFallback'] != false,
      deskPollIntervalSec: (desk['pollIntervalSec'] as num?)?.toInt() ?? 60,
      deskIdleThresholdMin: (desk['idleThresholdMin'] as num?)?.toInt() ?? 5,
      deskStreakGraceMin: (desk['streakGraceMin'] as num?)?.toInt() ?? 10,
      deskAppCategories: Map<String, String>.unmodifiable(deskAppCategories),
      placeEnabled: place['enabled'] == true,
      phoneEnabled: phone['enabled'] == true,
      weatherEnabled: weather['enabled'] == true,
      weatherCity: (weather['city'] as String? ?? '').trim(),
      weatherLatitude: (weather['latitude'] as num?)?.toDouble(),
      weatherLongitude: (weather['longitude'] as num?)?.toDouble(),
      weatherPollIntervalMin: (weather['pollIntervalMin'] as num?)?.toInt() ?? 45,
      weatherTempSwingThresholdC: (weather['tempSwingThresholdC'] as num?)?.toInt() ?? 6,
      musicEnabled: music['enabled'] == true,
      musicIncludeTrackInfo: music['includeTrackInfo'] != false,
      routineEnabled: routine['enabled'] == true,
      ambientEnabled: ambient['enabled'] == true,
      ambientRegion: rawRegion == 'NONE' ? 'NONE' : 'CN',
      ambientAutoSyncTimezone: ambient['autoSyncTimezone'] == true,
      presenceEnabled: presence['enabled'] == true,
      housePresenceEnabled: housePresence['enabled'] == true,
      calendarBusyEnabled: calendarBusy['enabled'] == true,
      habitEnabled: habit['enabled'] == true,
      habitWorkdayWindowDays: ((habit['workdayWindowDays'] as num?)?.toInt() ?? 21).clamp(14, 45),
      habitOffdayWindowDays: ((habit['offdayWindowDays'] as num?)?.toInt() ?? 56).clamp(28, 90),
      logEnabled: json['logEnabled'] != false,
    );
  }
}

@immutable
class PerceptionLedgerEntryView {
  const PerceptionLedgerEntryView({
    required this.id,
    required this.domain,
    required this.eventType,
    required this.summary,
    required this.source,
    required this.createdAt,
  });

  final String id;
  final String domain;
  final String eventType;
  final String summary;
  final String source;
  final int createdAt;

  factory PerceptionLedgerEntryView.fromJson(Map<String, dynamic> json) {
    return PerceptionLedgerEntryView(
      id: json['id'] as String? ?? '',
      domain: json['domain'] as String? ?? '',
      eventType: json['eventType'] as String? ?? '',
      summary: json['summary'] as String? ?? '',
      source: json['source'] as String? ?? '',
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class UnclassifiedDeskAppView {
  const UnclassifiedDeskAppView({
    required this.appName,
    required this.count,
    required this.lastSeenAt,
  });

  final String appName;
  final int count;
  final int lastSeenAt;

  factory UnclassifiedDeskAppView.fromJson(Map<String, dynamic> json) {
    final rawTs = json['lastSeenAt'];
    final lastSeenAt = rawTs is num
        ? rawTs.toInt()
        : (rawTs is String
              ? (DateTime.tryParse(rawTs.trim())?.millisecondsSinceEpoch ?? 0)
              : 0);
    return UnclassifiedDeskAppView(
      appName: (json['appName'] as String? ?? '').trim(),
      count: (json['count'] as num?)?.toInt() ?? 1,
      lastSeenAt: lastSeenAt,
    );
  }
}

@immutable
class HabitTimeRangeView {
  const HabitTimeRangeView({
    required this.startLabel,
    required this.endLabel,
    required this.iqrMin,
  });

  final String startLabel;
  final String endLabel;
  final int iqrMin;

  String get text => '$startLabel–$endLabel';

  static HabitTimeRangeView? tryFromJson(dynamic raw) {
    if (raw is! Map) return null;
    final labels = raw['rangeLabel'];
    if (labels is! List || labels.length < 2) return null;
    final s = (labels[0] as String? ?? '').trim();
    final e = (labels[1] as String? ?? '').trim();
    if (s.isEmpty || e.isEmpty) return null;
    return HabitTimeRangeView(
      startLabel: s,
      endLabel: e,
      iqrMin: (raw['iqrMin'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class HabitPeakWindowView {
  const HabitPeakWindowView({required this.label, required this.hitRatio});

  final String label;
  final double hitRatio;

  factory HabitPeakWindowView.fromJson(Map<String, dynamic> json) {
    return HabitPeakWindowView(
      label: (json['label'] as String? ?? '').trim(),
      hitRatio: (json['hitRatio'] as num?)?.toDouble() ?? 0,
    );
  }
}

@immutable
class HabitBucketStatsView {
  const HabitBucketStatsView({
    required this.bucket,
    required this.windowDays,
    required this.minSampleDays,
    required this.sampleDays,
    required this.confidence,
    this.activeStart,
    this.activeEnd,
    this.peakChatWindows = const <HabitPeakWindowView>[],
  });

  final String bucket;
  final int windowDays;
  final int minSampleDays;
  final int sampleDays;
  final String confidence;
  final HabitTimeRangeView? activeStart;
  final HabitTimeRangeView? activeEnd;
  final List<HabitPeakWindowView> peakChatWindows;

  factory HabitBucketStatsView.fromJson(Map<String, dynamic> json) {
    final rawPeaks = json['peakChatWindows'];
    final peaks = rawPeaks is List
        ? rawPeaks
              .whereType<Map<dynamic, dynamic>>()
              .map((e) => HabitPeakWindowView.fromJson(Map<String, dynamic>.from(e)))
              .where((e) => e.label.isNotEmpty)
              .toList(growable: false)
        : const <HabitPeakWindowView>[];
    return HabitBucketStatsView(
      bucket: (json['bucket'] as String? ?? '').trim(),
      windowDays: (json['windowDays'] as num?)?.toInt() ?? 21,
      minSampleDays: (json['minSampleDays'] as num?)?.toInt() ?? 7,
      sampleDays: (json['sampleDays'] as num?)?.toInt() ?? 0,
      confidence: (json['confidence'] as String? ?? 'insufficient').trim(),
      activeStart: HabitTimeRangeView.tryFromJson(json['activeStartMin']),
      activeEnd: HabitTimeRangeView.tryFromJson(json['activeEndMin']),
      peakChatWindows: peaks,
    );
  }
}

@immutable
class HabitProfileSummaryView {
  const HabitProfileSummaryView({
    required this.updatedAt,
    required this.timeZone,
    required this.dataBasis,
    required this.workday,
    required this.offday,
  });

  final int updatedAt;
  final String timeZone;
  final String dataBasis;
  final HabitBucketStatsView workday;
  final HabitBucketStatsView offday;

  static HabitProfileSummaryView? tryFromJson(dynamic raw) {
    if (raw is! Map) return null;
    final map = Map<String, dynamic>.from(raw);
    final wd = map['workday'];
    final od = map['offday'];
    if (wd is! Map || od is! Map) return null;
    return HabitProfileSummaryView(
      updatedAt: (map['updatedAt'] as num?)?.toInt() ?? 0,
      timeZone: (map['timeZone'] as String? ?? '').trim(),
      dataBasis: (map['dataBasis'] as String? ?? 'chat_only').trim(),
      workday: HabitBucketStatsView.fromJson(Map<String, dynamic>.from(wd)),
      offday: HabitBucketStatsView.fromJson(Map<String, dynamic>.from(od)),
    );
  }
}

@immutable
class PerceptionLedgerView {
  const PerceptionLedgerView({
    this.enabled = false,
    this.sources = const <String, bool>{},
    this.snapshot = const <String, dynamic>{},
    this.habitProfile,
    this.counts = const <String, int>{},
    this.recentEvents = const <PerceptionLedgerEntryView>[],
    this.triggerCount = 0,
    this.unclassifiedDeskApps = const <UnclassifiedDeskAppView>[],
  });

  final bool enabled;
  final Map<String, bool> sources;
  final Map<String, dynamic> snapshot;
  final HabitProfileSummaryView? habitProfile;
  final Map<String, int> counts;
  final List<PerceptionLedgerEntryView> recentEvents;
  final int triggerCount;
  final List<UnclassifiedDeskAppView> unclassifiedDeskApps;

  int countOf(String domain) => counts[domain] ?? 0;
  int get totalCount => counts.values.fold(0, (a, b) => a + b);

  PerceptionLedgerView copyWith({
    bool? enabled,
    Map<String, bool>? sources,
    Map<String, dynamic>? snapshot,
    HabitProfileSummaryView? habitProfile,
    bool clearHabitProfile = false,
    Map<String, int>? counts,
    List<PerceptionLedgerEntryView>? recentEvents,
    int? triggerCount,
    List<UnclassifiedDeskAppView>? unclassifiedDeskApps,
  }) {
    return PerceptionLedgerView(
      enabled: enabled ?? this.enabled,
      sources: sources ?? this.sources,
      snapshot: snapshot ?? this.snapshot,
      habitProfile: clearHabitProfile ? null : (habitProfile ?? this.habitProfile),
      counts: counts ?? this.counts,
      recentEvents: recentEvents ?? this.recentEvents,
      triggerCount: triggerCount ?? this.triggerCount,
      unclassifiedDeskApps: unclassifiedDeskApps ?? this.unclassifiedDeskApps,
    );
  }

  factory PerceptionLedgerView.fromJson(Map<String, dynamic> json) {
    final rawSources = json['sources'];
    final sources = <String, bool>{};
    if (rawSources is Map) {
      for (final e in rawSources.entries) {
        if (e.key is String) sources[e.key as String] = e.value == true;
      }
    }
    final rawCounts = json['counts'];
    final counts = <String, int>{};
    if (rawCounts is Map) {
      for (final e in rawCounts.entries) {
        if (e.key is String && e.value is num) {
          counts[e.key as String] = (e.value as num).toInt();
        }
      }
    }
    final rawSnap = json['snapshot'];
    final snapshot = rawSnap is Map
        ? Map<String, dynamic>.from(rawSnap)
        : const <String, dynamic>{};
    final rawEvents = json['recentEvents'];
    final recentEvents = rawEvents is List
        ? rawEvents
              .whereType<Map<dynamic, dynamic>>()
              .map((e) => PerceptionLedgerEntryView.fromJson(Map<String, dynamic>.from(e)))
              .toList(growable: false)
        : const <PerceptionLedgerEntryView>[];
    final rawUnclassified = json['unclassifiedDeskApps'];
    final unclassifiedDeskApps = rawUnclassified is List
        ? rawUnclassified
              .whereType<Map<dynamic, dynamic>>()
              .map((e) => UnclassifiedDeskAppView.fromJson(Map<String, dynamic>.from(e)))
              .where((e) => e.appName.isNotEmpty)
              .toList(growable: false)
        : const <UnclassifiedDeskAppView>[];
    return PerceptionLedgerView(
      enabled: json['enabled'] == true,
      sources: sources,
      snapshot: snapshot,
      habitProfile: HabitProfileSummaryView.tryFromJson(json['habitProfile']),
      counts: counts,
      recentEvents: recentEvents,
      triggerCount: (json['triggerCount'] as num?)?.toInt() ?? 0,
      unclassifiedDeskApps: unclassifiedDeskApps,
    );
  }
}

@immutable
class PairedDeviceView {
  const PairedDeviceView({
    required this.deviceId,
    required this.deviceName,
    required this.platform,
    required this.createdAt,
    required this.lastSeenAt,
    this.hasPushToken = false,
  });

  final String deviceId;
  final String deviceName;
  final String platform;
  final int createdAt;
  final int lastSeenAt;
  final bool hasPushToken;

  factory PairedDeviceView.fromJson(Map<String, dynamic> json) {
    return PairedDeviceView(
      deviceId: json['deviceId'] as String? ?? '',
      deviceName: json['deviceName'] as String? ?? 'Device',
      platform: json['platform'] as String? ?? 'unknown',
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      lastSeenAt: (json['lastSeenAt'] as num?)?.toInt() ?? 0,
      hasPushToken: json['hasPushToken'] == true,
    );
  }
}

@immutable
class UserPromptHistoryItem {
  const UserPromptHistoryItem({
    required this.version,
    required this.content,
    required this.firstSentAt,
    required this.lastSentAt,
    this.sentTurns = 1,
  });

  final int version;
  final String content;
  final int firstSentAt;
  final int lastSentAt;
  final int sentTurns;

  factory UserPromptHistoryItem.fromJson(Map<String, dynamic> json) {
    return UserPromptHistoryItem(
      version: (json['version'] as num?)?.toInt() ?? 1,
      content: json['content'] as String? ?? '',
      firstSentAt: (json['firstSentAt'] as num?)?.toInt() ?? 0,
      lastSentAt: (json['lastSentAt'] as num?)?.toInt() ?? 0,
      sentTurns: (json['sentTurns'] as num?)?.toInt() ?? 1,
    );
  }
}

@immutable
class SettingsSnapshot {
  const SettingsSnapshot({
    this.timezone = 'Asia/Shanghai',
    this.providers = const <String, ProviderSettingsView>{},
    this.chatSlot,
    this.chatCandidates = const <ModelSlotView>[],
    this.fallbackSlots = const <ModelSlotView>[],
    this.memoryTaskSlot,
    this.digestSlot,
    this.cinemaDigestSlot,
    this.decisionSlot,
    this.embeddingSlot,
    this.imageGenSlot,
    this.thinkingEnabled = true,
    this.thinkingLevel = 'medium',
    this.chatContextLimit,
    this.soloContextLimit,
    this.userAvatarUrl,
    this.residentAvatarUrl,
    this.residentStatus,
    this.identity,
    this.circadian = const CircadianSettings(),
    this.pulse = const PulseSettings(),
    this.residentSchedule,
    this.perception = const PerceptionSettings(),
    this.desktopNotifyEnabled = true,
    this.webhookEnabled = false,
    this.webhookUrl = '',
    this.barkEnabled = false,
    this.barkServerUrl = '',
    this.hasBarkKey = false,
    this.ntfyEnabled = false,
    this.ntfyServerUrl = '',
    this.ntfyTopic = '',
    this.hasNtfyToken = false,
    this.devices = const <PairedDeviceView>[],
    this.bash = const BashSettings(),
    this.webSearch = const WebSearchSettings(),
    this.worldWebcam = const WorldWebcamSettings(),
    this.mcpServers = const <McpServerView>[],
    this.memoryMcp = const MemoryMcpSettings(),
    this.cinema = const CinemaSettings(),
    this.music = const MusicSettings(),
    this.mediaCleanup = const MediaCleanupSettings(),
    this.backup = const BackupSettings(),
    this.hubEnabled = true,
    this.tools = const <ToolCatalogItemView>[],
    this.disabledTools = const <String>[],
    this.systemInfo,
    this.recallEvalMode = false,
    this.recallEvalNoticeResident = false,
    this.dynamicStyleAnchor = false,
    this.serviceDevice = '',
    this.userPrompt = '',
    this.userPromptUpdatedAt,
    this.userPromptHistory = const <UserPromptHistoryItem>[],
  });

  final String timezone;
  final Map<String, ProviderSettingsView> providers;
  final ModelSlotView? chatSlot;
  final List<ModelSlotView> chatCandidates;
  final List<ModelSlotView> fallbackSlots;
  final ModelSlotView? memoryTaskSlot;
  final ModelSlotView? digestSlot;
  final ModelSlotView? cinemaDigestSlot;
  final ModelSlotView? decisionSlot;
  final ModelSlotView? embeddingSlot;
  final ModelSlotView? imageGenSlot;
  final bool thinkingEnabled;
  final String thinkingLevel;
  final int? chatContextLimit;
  final int? soloContextLimit;
  final String? userAvatarUrl;
  final String? residentAvatarUrl;
  final ResidentStatus? residentStatus;
  final IdentityInfo? identity;
  final CircadianSettings circadian;
  final PulseSettings pulse;
  final ResidentScheduleView? residentSchedule;
  final PerceptionSettings perception;
  final bool desktopNotifyEnabled;
  final bool webhookEnabled;
  final String webhookUrl;
  final bool barkEnabled;
  final String barkServerUrl;
  final bool hasBarkKey;
  final bool ntfyEnabled;
  final String ntfyServerUrl;
  final String ntfyTopic;
  final bool hasNtfyToken;
  final List<PairedDeviceView> devices;
  final BashSettings bash;
  final WebSearchSettings webSearch;
  final WorldWebcamSettings worldWebcam;
  final List<McpServerView> mcpServers;
  final MemoryMcpSettings memoryMcp;
  final CinemaSettings cinema;
  final MusicSettings music;
  final MediaCleanupSettings mediaCleanup;
  final BackupSettings backup;
  final bool hubEnabled;
  final List<ToolCatalogItemView> tools;
  final List<String> disabledTools;
  final SystemInfoView? systemInfo;
  final bool recallEvalMode;
  final bool recallEvalNoticeResident;
  final bool dynamicStyleAnchor;
  final String serviceDevice;
  final String userPrompt;
  final int? userPromptUpdatedAt;
  final List<UserPromptHistoryItem> userPromptHistory;

  SettingsSnapshot copyWith({
    String? userAvatarUrl,
    String? residentAvatarUrl,
    MemoryMcpSettings? memoryMcp,
    bool? recallEvalMode,
    bool? recallEvalNoticeResident,
  }) {
    return SettingsSnapshot(
      timezone: timezone,
      providers: providers,
      chatSlot: chatSlot,
      chatCandidates: chatCandidates,
      fallbackSlots: fallbackSlots,
      memoryTaskSlot: memoryTaskSlot,
      digestSlot: digestSlot,
      cinemaDigestSlot: cinemaDigestSlot,
      decisionSlot: decisionSlot,
      embeddingSlot: embeddingSlot,
      imageGenSlot: imageGenSlot,
      thinkingEnabled: thinkingEnabled,
      thinkingLevel: thinkingLevel,
      chatContextLimit: chatContextLimit,
      soloContextLimit: soloContextLimit,
      userAvatarUrl: userAvatarUrl ?? this.userAvatarUrl,
      residentAvatarUrl: residentAvatarUrl ?? this.residentAvatarUrl,
      residentStatus: residentStatus,
      identity: identity,
      circadian: circadian,
      pulse: pulse,
      residentSchedule: residentSchedule,
      perception: perception,
      desktopNotifyEnabled: desktopNotifyEnabled,
      webhookEnabled: webhookEnabled,
      webhookUrl: webhookUrl,
      barkEnabled: barkEnabled,
      barkServerUrl: barkServerUrl,
      hasBarkKey: hasBarkKey,
      ntfyEnabled: ntfyEnabled,
      ntfyServerUrl: ntfyServerUrl,
      ntfyTopic: ntfyTopic,
      hasNtfyToken: hasNtfyToken,
      devices: devices,
      bash: bash,
      webSearch: webSearch,
      mcpServers: mcpServers,
      memoryMcp: memoryMcp ?? this.memoryMcp,
      cinema: cinema,
      music: music,
      mediaCleanup: mediaCleanup,
      backup: backup,
      hubEnabled: hubEnabled,
      tools: tools,
      disabledTools: disabledTools,
      systemInfo: systemInfo,
      recallEvalMode: recallEvalMode ?? this.recallEvalMode,
      recallEvalNoticeResident:
          recallEvalNoticeResident ?? this.recallEvalNoticeResident,
      dynamicStyleAnchor: dynamicStyleAnchor,
      serviceDevice: serviceDevice,
      userPrompt: userPrompt,
      userPromptUpdatedAt: userPromptUpdatedAt,
      userPromptHistory: userPromptHistory,
    );
  }

  factory SettingsSnapshot.fromJson(Map<String, dynamic> json) {
    final llm = json['llm'] is Map<String, dynamic>
        ? json['llm'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final rawProviders = llm['providers'];
    final providers = <String, ProviderSettingsView>{};
    if (rawProviders is Map<String, dynamic>) {
      for (final entry in rawProviders.entries) {
        if (entry.value is Map<String, dynamic>) {
          providers[entry.key] = ProviderSettingsView.fromJson(
            entry.key,
            entry.value as Map<String, dynamic>,
          );
        }
      }
    }
    final slots = llm['slots'] is Map<String, dynamic>
        ? llm['slots'] as Map<String, dynamic>
        : const <String, dynamic>{};
    ModelSlotView? parseSlot(String key) {
      final raw = slots[key];
      return raw is Map<String, dynamic> ? ModelSlotView.fromJson(raw) : null;
    }
    final rawChatCandidates = slots['chatCandidates'];
    final chatCandidates = <ModelSlotView>[];
    if (rawChatCandidates is List<dynamic>) {
      for (final c in rawChatCandidates) {
        if (c is Map<String, dynamic>) {
          final parsed = ModelSlotView.fromJson(c);
          if (parsed.provider.isNotEmpty && parsed.model.isNotEmpty) {
            chatCandidates.add(parsed);
          }
        }
      }
    }
    final rawFallbacks = slots['fallbacks'];
    final fallbackSlots = <ModelSlotView>[];
    if (rawFallbacks is List<dynamic>) {
      for (final f in rawFallbacks) {
        if (f is Map<String, dynamic>) {
          fallbackSlots.add(ModelSlotView.fromJson(f));
        }
      }
    }
    final thinking = llm['thinking'] is Map<String, dynamic>
        ? llm['thinking'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final thinkingEnabled = thinking['enabled'] != false;
    final rawLevel = thinking['level'] as String?;
    final thinkingLevel = (rawLevel == 'off' ||
            rawLevel == 'low' ||
            rawLevel == 'medium' ||
            rawLevel == 'high' ||
            rawLevel == 'xhigh')
        ? rawLevel!
        : (thinkingEnabled ? 'medium' : 'off');
    final rawLimits = llm['contextLimits'] is Map<String, dynamic>
        ? llm['contextLimits'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final rawAvatars = json['avatars'] is Map<String, dynamic>
        ? json['avatars'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final rawIdentity = json['identity'];

    final rawCircadian = json['circadian'] is Map<String, dynamic>
        ? json['circadian'] as Map<String, dynamic>
        : const <String, dynamic>{};

    final rawNotif = json['notifications'] is Map<String, dynamic>
        ? json['notifications'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final rawChannels = rawNotif['channels'] is Map<String, dynamic>
        ? rawNotif['channels'] as Map<String, dynamic>
        : rawNotif;
    final desktopMap = rawChannels['desktop'] is Map<String, dynamic>
        ? rawChannels['desktop'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final webhookMap = rawChannels['webhook'] is Map<String, dynamic>
        ? rawChannels['webhook'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final barkMap = rawChannels['bark'] is Map<String, dynamic>
        ? rawChannels['bark'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final ntfyMap = rawChannels['ntfy'] is Map<String, dynamic>
        ? rawChannels['ntfy'] as Map<String, dynamic>
        : const <String, dynamic>{};

    final rawDevices = json['devices'];
    final devices = <PairedDeviceView>[];
    if (rawDevices is List<dynamic>) {
      for (final item in rawDevices) {
        if (item is Map<String, dynamic>) {
          devices.add(PairedDeviceView.fromJson(item));
        }
      }
    }
    final rawSystem = json['system'];

    return SettingsSnapshot(
      timezone: json['timezone'] as String? ?? 'Asia/Shanghai',
      providers: providers,
      chatSlot: parseSlot('chat'),
      chatCandidates: chatCandidates,
      fallbackSlots: fallbackSlots,
      memoryTaskSlot: parseSlot('memory_task'),
      digestSlot: parseSlot('digest'),
      cinemaDigestSlot: parseSlot('cinema_digest'),
      decisionSlot: parseSlot('decision'),
      embeddingSlot: parseSlot('embedding'),
      imageGenSlot: parseSlot('image_gen'),
      thinkingEnabled: thinkingEnabled,
      thinkingLevel: thinkingLevel,
      chatContextLimit: (rawLimits['chat'] as num?)?.toInt(),
      soloContextLimit: (rawLimits['solo'] as num?)?.toInt(),
      userAvatarUrl: rawAvatars['userUrl'] as String?,
      residentAvatarUrl: rawAvatars['residentUrl'] as String?,
      residentStatus: json['residentStatus'] is Map<String, dynamic>
          ? ResidentStatus.fromJson(json['residentStatus'] as Map<String, dynamic>)
          : null,
      identity: rawIdentity is Map<String, dynamic>
          ? IdentityInfo.fromJson(rawIdentity)
          : null,
      circadian: CircadianSettings.fromJson(rawCircadian),
      pulse: json['pulse'] is Map<String, dynamic>
          ? PulseSettings.fromJson(json['pulse'] as Map<String, dynamic>)
          : const PulseSettings(),
      residentSchedule: json['residentSchedule'] is Map<String, dynamic>
          ? ResidentScheduleView.fromJson(json['residentSchedule'] as Map<String, dynamic>)
          : null,
      perception: json['perception'] is Map<String, dynamic>
          ? PerceptionSettings.fromJson(json['perception'] as Map<String, dynamic>)
          : const PerceptionSettings(),
      desktopNotifyEnabled: desktopMap['enabled'] != false,
      webhookEnabled: webhookMap['enabled'] == true,
      webhookUrl: webhookMap['url'] as String? ?? '',
      barkEnabled: barkMap['enabled'] == true,
      barkServerUrl: barkMap['serverUrl'] as String? ?? '',
      hasBarkKey: rawNotif['hasBarkKey'] == true,
      ntfyEnabled: ntfyMap['enabled'] == true,
      ntfyServerUrl: ntfyMap['serverUrl'] as String? ?? '',
      ntfyTopic: ntfyMap['topic'] as String? ?? '',
      hasNtfyToken: rawNotif['hasNtfyToken'] == true,
      devices: devices,
      bash: json['bash'] is Map<String, dynamic>
          ? BashSettings.fromJson(json['bash'] as Map<String, dynamic>)
          : const BashSettings(),
      webSearch: json['webSearch'] is Map<String, dynamic>
          ? WebSearchSettings.fromJson(json['webSearch'] as Map<String, dynamic>)
          : const WebSearchSettings(),
      worldWebcam: json['worldWebcam'] is Map<String, dynamic>
          ? WorldWebcamSettings.fromJson(json['worldWebcam'] as Map<String, dynamic>)
          : const WorldWebcamSettings(),
      mcpServers: (json['mcpServers'] is List<dynamic>)
          ? (json['mcpServers'] as List<dynamic>)
              .whereType<Map<String, dynamic>>()
              .map(McpServerView.fromJson)
              .toList(growable: false)
          : const <McpServerView>[],
      memoryMcp: json['memoryMcp'] is Map<String, dynamic>
          ? MemoryMcpSettings.fromJson(json['memoryMcp'] as Map<String, dynamic>)
          : const MemoryMcpSettings(),
      cinema: json['cinema'] is Map<String, dynamic>
          ? CinemaSettings.fromJson(json['cinema'] as Map<String, dynamic>)
          : const CinemaSettings(),
      music: json['music'] is Map<String, dynamic>
          ? MusicSettings.fromJson(json['music'] as Map<String, dynamic>)
          : const MusicSettings(),
      mediaCleanup: json['mediaCleanup'] is Map<String, dynamic>
          ? MediaCleanupSettings.fromJson(json['mediaCleanup'] as Map<String, dynamic>)
          : const MediaCleanupSettings(),
      backup: json['backup'] is Map<String, dynamic>
          ? BackupSettings.fromJson(json['backup'] as Map<String, dynamic>)
          : const BackupSettings(),
      hubEnabled: json['hub'] is Map<String, dynamic>
          ? (json['hub'] as Map<String, dynamic>)['enabled'] != false
          : true,
      tools: (json['tools'] is List<dynamic>)
          ? (json['tools'] as List<dynamic>)
              .whereType<Map<String, dynamic>>()
              .map(ToolCatalogItemView.fromJson)
              .toList(growable: false)
          : const <ToolCatalogItemView>[],
      disabledTools: (json['disabledTools'] is List<dynamic>)
          ? (json['disabledTools'] as List<dynamic>).whereType<String>().toList(growable: false)
          : const <String>[],
      systemInfo: rawSystem is Map<String, dynamic>
          ? SystemInfoView.fromJson(rawSystem)
          : null,
      recallEvalMode: json['recallEvalMode'] == true,
      recallEvalNoticeResident: json['recallEvalNoticeResident'] == true,
      dynamicStyleAnchor: json['dynamicStyleAnchor'] == true,
      serviceDevice: json['serviceDevice'] as String? ?? '',
      userPrompt: json['userPrompt'] as String? ?? '',
      userPromptUpdatedAt: (json['userPromptUpdatedAt'] as num?)?.toInt(),
      userPromptHistory: (json['userPromptHistory'] is List<dynamic>)
          ? (json['userPromptHistory'] as List<dynamic>)
              .whereType<Map<String, dynamic>>()
              .map(UserPromptHistoryItem.fromJson)
              .toList(growable: false)
          : const <UserPromptHistoryItem>[],
    );
  }
}

@immutable
class BashSettings {
  const BashSettings({
    this.allowedDirs = const <String>[],
    this.deskDir,
    this.timeoutMs = 30000,
    this.maxOutputChars = 8000,
  });

  final List<String> allowedDirs;
  final String? deskDir;
  final int timeoutMs;
  final int maxOutputChars;

  factory BashSettings.fromJson(Map<String, dynamic> json) {
    final rawDirs = json['allowedDirs'];
    final rawDesk = (json['deskDir'] as String?)?.trim();
    return BashSettings(
      allowedDirs: rawDirs is List<dynamic>
          ? rawDirs
              .whereType<String>()
              .map((d) => d.trim())
              .where((d) => d.isNotEmpty)
              .toList(growable: false)
          : const <String>[],
      deskDir: (rawDesk != null && rawDesk.isNotEmpty) ? rawDesk : null,
      timeoutMs: (json['timeoutMs'] as num?)?.toInt() ?? 30000,
      maxOutputChars: (json['maxOutputChars'] as num?)?.toInt() ?? 8000,
    );
  }
}

@immutable
class WebSearchSettings {
  const WebSearchSettings({
    this.enabled = true,
    this.provider = 'tavily',
    this.defaultMaxResults = 5,
    this.timeoutMs = 15000,
    this.tavilyKeyConfigured = false,
  });

  final bool enabled;
  final String provider;
  final int defaultMaxResults;
  final int timeoutMs;
  final bool tavilyKeyConfigured;

  bool get isReady => enabled && tavilyKeyConfigured;

  factory WebSearchSettings.fromJson(Map<String, dynamic> json) {
    return WebSearchSettings(
      enabled: json['enabled'] != false,
      provider: (json['provider'] as String?)?.trim().isNotEmpty == true
          ? (json['provider'] as String).trim()
          : 'tavily',
      defaultMaxResults: (json['defaultMaxResults'] as num?)?.toInt() ?? 5,
      timeoutMs: (json['timeoutMs'] as num?)?.toInt() ?? 15000,
      tavilyKeyConfigured: json['tavilyKeyConfigured'] == true,
    );
  }
}

@immutable
class WorldWebcamSettings {
  const WorldWebcamSettings({
    this.windyKeyConfigured = false,
  });

  final bool windyKeyConfigured;

  bool get isReady => windyKeyConfigured;

  factory WorldWebcamSettings.fromJson(Map<String, dynamic> json) {
    return WorldWebcamSettings(
      windyKeyConfigured: json['windyKeyConfigured'] == true,
    );
  }
}

@immutable
class MemoryMcpTokenView {
  const MemoryMcpTokenView({
    required this.id,
    required this.name,
    this.accessMode,
    this.createdAt = 0,
    this.lastUsedAt,
  });

  final String id;
  final String name;
  final String? accessMode;
  final int createdAt;
  final int? lastUsedAt;

  factory MemoryMcpTokenView.fromJson(Map<String, dynamic> json) {
    final rawMode = (json['accessMode'] as String?)?.trim();
    return MemoryMcpTokenView(
      id: json['id'] as String? ?? '',
      name: json['name'] as String? ?? '',
      accessMode: (rawMode == 'read_only' || rawMode == 'read_write')
          ? rawMode
          : null,
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      lastUsedAt: (json['lastUsedAt'] as num?)?.toInt(),
    );
  }
}

@immutable
class MemoryMcpSettings {
  const MemoryMcpSettings({
    this.enabled = false,
    this.accessMode = 'read_only',
    this.allowRemote = false,
    this.protectCoreFiles = true,
    this.maxOutputChars = 12000,
    this.disabledTools = const <String>[],
    this.replayToolsEnabled = false,
    this.tokens = const <MemoryMcpTokenView>[],
  });

  final bool enabled;
  final String accessMode;
  final bool allowRemote;
  final bool protectCoreFiles;
  final int maxOutputChars;
  final List<String> disabledTools;
  final bool replayToolsEnabled;
  final List<MemoryMcpTokenView> tokens;

  bool get isReadWrite => accessMode == 'read_write';

  factory MemoryMcpSettings.fromJson(Map<String, dynamic> json) {
    final rawMode = (json['accessMode'] as String?)?.trim();
    final rawDisabled = json['disabledTools'];
    final rawTokens = json['tokens'];
    return MemoryMcpSettings(
      enabled: json['enabled'] == true,
      accessMode: rawMode == 'read_write' ? 'read_write' : 'read_only',
      allowRemote: json['allowRemote'] == true,
      protectCoreFiles: json['protectCoreFiles'] != false,
      maxOutputChars: (json['maxOutputChars'] as num?)?.toInt() ?? 12000,
      disabledTools: rawDisabled is List<dynamic>
          ? rawDisabled.whereType<String>().toList(growable: false)
          : const <String>[],
      replayToolsEnabled: json['replayToolsEnabled'] == true,
      tokens: rawTokens is List<dynamic>
          ? rawTokens
              .whereType<Map<String, dynamic>>()
              .map(MemoryMcpTokenView.fromJson)
              .where((t) => t.id.isNotEmpty)
              .toList(growable: false)
          : const <MemoryMcpTokenView>[],
    );
  }
}

@immutable
class McpServerView {
  const McpServerView({
    required this.id,
    required this.enabled,
    required this.transport,
    this.description,
    this.command,
    this.args = const <String>[],
    this.url,
    this.trustLevel = 'confirm',
    this.timeoutMs = 30000,
    this.status = 'disabled',
    this.toolCount = 0,
    this.tools = const <String>[],
    this.lastError,
  });

  final String id;
  final bool enabled;
  final String transport;
  final String? description;
  final String? command;
  final List<String> args;
  final String? url;
  final String trustLevel;
  final int timeoutMs;
  final String status;
  final int toolCount;
  final List<String> tools;
  final String? lastError;

  factory McpServerView.fromJson(Map<String, dynamic> json) {
    final rawArgs = json['args'];
    final rawTools = json['tools'];
    return McpServerView(
      id: json['id'] as String? ?? '',
      enabled: json['enabled'] != false,
      transport: json['transport'] as String? ?? 'stdio',
      description: json['description'] as String?,
      command: json['command'] as String?,
      args: rawArgs is List<dynamic>
          ? rawArgs.whereType<String>().toList(growable: false)
          : const <String>[],
      url: json['url'] as String?,
      trustLevel: json['trustLevel'] as String? ?? 'confirm',
      timeoutMs: (json['timeoutMs'] as num?)?.toInt() ?? 30000,
      status: json['status'] as String? ?? 'disabled',
      toolCount: (json['toolCount'] as num?)?.toInt() ?? 0,
      tools: rawTools is List<dynamic>
          ? rawTools.whereType<String>().toList(growable: false)
          : const <String>[],
      lastError: json['lastError'] as String?,
    );
  }

  Map<String, dynamic> toConfigJson({bool? overrideEnabled, String? overrideTrustLevel}) => {
        'id': id,
        'enabled': overrideEnabled ?? enabled,
        'transport': transport,
        if (description != null && description!.isNotEmpty) 'description': description,
        if (command != null && command!.isNotEmpty) 'command': command,
        if (args.isNotEmpty) 'args': args,
        if (url != null && url!.isNotEmpty) 'url': url,
        'trustLevel': overrideTrustLevel ?? trustLevel,
        'timeoutMs': timeoutMs,
      };
}

@immutable
class McpPresetView {
  const McpPresetView({
    required this.id,
    required this.label,
    required this.description,
    required this.transport,
    this.command,
    this.args = const <String>[],
    this.env = const <String, String>{},
    this.url,
    this.headers = const <String, String>{},
    this.trustLevel = 'confirm',
    this.autoAllowTools = const <String>[],
    this.includeTools = const <String>[],
    this.excludeTools = const <String>[],
    this.secretKeys = const <String>[],
    this.companionChrome,
  });

  final String id;
  final String label;
  final String description;
  final String transport;
  final String? command;
  final List<String> args;
  final Map<String, String> env;
  final String? url;
  final Map<String, String> headers;
  final String trustLevel;
  final List<String> autoAllowTools;
  final List<String> includeTools;
  final List<String> excludeTools;
  final List<String> secretKeys;
  final Map<String, dynamic>? companionChrome;

  factory McpPresetView.fromJson(Map<String, dynamic> json) {
    Map<String, String> parseMap(Object? raw) {
      if (raw is! Map<String, dynamic>) return const <String, String>{};
      return {
        for (final e in raw.entries)
          if (e.value is String) e.key: e.value as String,
      };
    }

    final rawArgs = json['args'];
    final rawAutoAllow = json['autoAllowTools'];
    final rawInclude = json['includeTools'];
    final rawExclude = json['excludeTools'];
    final rawSecrets = json['secretKeys'];
    final rawCompanion = json['companionChrome'];
    return McpPresetView(
      id: json['id'] as String? ?? '',
      label: json['label'] as String? ?? '',
      description: json['description'] as String? ?? '',
      transport: json['transport'] as String? ?? 'stdio',
      command: json['command'] as String?,
      args: rawArgs is List<dynamic>
          ? rawArgs.whereType<String>().toList(growable: false)
          : const <String>[],
      env: parseMap(json['env']),
      url: json['url'] as String?,
      headers: parseMap(json['headers']),
      trustLevel: json['trustLevel'] as String? ?? 'confirm',
      autoAllowTools: rawAutoAllow is List<dynamic>
          ? rawAutoAllow.whereType<String>().toList(growable: false)
          : const <String>[],
      includeTools: rawInclude is List<dynamic>
          ? rawInclude.whereType<String>().toList(growable: false)
          : const <String>[],
      excludeTools: rawExclude is List<dynamic>
          ? rawExclude.whereType<String>().toList(growable: false)
          : const <String>[],
      secretKeys: rawSecrets is List<dynamic>
          ? rawSecrets.whereType<String>().toList(growable: false)
          : const <String>[],
      companionChrome: rawCompanion is Map<String, dynamic>
          ? Map<String, dynamic>.unmodifiable(rawCompanion)
          : null,
    );
  }
}

@immutable
class PendingToolApproval {
  const PendingToolApproval({
    required this.approvalId,
    required this.turnId,
    required this.toolName,
    required this.summary,
    this.arguments = const <String, dynamic>{},
    this.expiresAt = 0,
  });

  final String approvalId;
  final String turnId;
  final String toolName;
  final String summary;
  final Map<String, dynamic> arguments;
  final int expiresAt;

  factory PendingToolApproval.fromJson(Map<String, dynamic> json) {
    final rawArgs = json['arguments'];
    return PendingToolApproval(
      approvalId: json['approvalId'] as String? ?? '',
      turnId: json['turnId'] as String? ?? '',
      toolName: json['toolName'] as String? ?? '',
      summary: json['summary'] as String? ?? '',
      arguments: rawArgs is Map<String, dynamic> ? rawArgs : const <String, dynamic>{},
      expiresAt: (json['expiresAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class AskUserOptionView {
  const AskUserOptionView({
    required this.id,
    required this.label,
    this.description,
  });

  final String id;
  final String label;
  final String? description;

  factory AskUserOptionView.fromJson(Map<String, dynamic> json) {
    return AskUserOptionView(
      id: json['id'] as String? ?? '',
      label: json['label'] as String? ?? '',
      description: json['description'] as String?,
    );
  }
}

@immutable
class AskUserBrowserFillView {
  const AskUserBrowserFillView({
    this.serverId,
    required this.ref,
    this.tabId,
    this.pressEnter = false,
    this.fieldLabel,
  });

  final String? serverId;
  final String ref;
  final int? tabId;
  final bool pressEnter;
  final String? fieldLabel;

  factory AskUserBrowserFillView.fromJson(Map<String, dynamic> json) {
    return AskUserBrowserFillView(
      serverId: json['serverId'] as String?,
      ref: json['ref'] as String? ?? '',
      tabId: (json['tabId'] as num?)?.toInt(),
      pressEnter: json['pressEnter'] == true,
      fieldLabel: json['fieldLabel'] as String?,
    );
  }
}

@immutable
class PendingAskUser {
  const PendingAskUser({
    required this.askId,
    required this.turnId,
    required this.kind,
    required this.title,
    this.description,
    this.options = const <AskUserOptionView>[],
    this.allowCustomText = false,
    this.placeholder,
    this.confirmLabel,
    this.sensitive = false,
    this.browserFill,
    this.expiresAt = 0,
  });

  final String askId;
  final String turnId;
  final String kind;
  final String title;
  final String? description;
  final List<AskUserOptionView> options;
  final bool allowCustomText;
  final String? placeholder;
  final String? confirmLabel;
  final bool sensitive;
  final AskUserBrowserFillView? browserFill;
  final int expiresAt;

  bool get isSensitive => sensitive || kind == 'sensitive_fill';

  factory PendingAskUser.fromJson(Map<String, dynamic> json) {
    final rawOptions = json['options'];
    final options = rawOptions is List
        ? rawOptions
            .whereType<Map<dynamic, dynamic>>()
            .map((e) => AskUserOptionView.fromJson(Map<String, dynamic>.from(e)))
            .toList()
        : const <AskUserOptionView>[];
    final rawFill = json['browserFill'];
    return PendingAskUser(
      askId: json['askId'] as String? ?? '',
      turnId: json['turnId'] as String? ?? '',
      kind: json['kind'] as String? ?? 'text',
      title: json['title'] as String? ?? '',
      description: (json['question'] as String?) ?? (json['description'] as String?),
      options: options,
      allowCustomText: json['allowCustomText'] == true,
      placeholder: json['placeholder'] as String?,
      confirmLabel: json['confirmLabel'] as String?,
      sensitive: json['sensitive'] == true,
      browserFill: rawFill is Map<dynamic, dynamic>
          ? AskUserBrowserFillView.fromJson(Map<String, dynamic>.from(rawFill))
          : null,
      expiresAt: (json['expiresAt'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class UsageBucket {
  const UsageBucket({
    this.turnCount = 0,
    this.inputTokens = 0,
    this.outputTokens = 0,
    this.cacheReadTokens = 0,
    this.cacheWriteTokens = 0,
    this.cacheHitRate = 0.0,
    this.estimatedCostUsd = 0.0,
  });

  final int turnCount;
  final int inputTokens;
  final int outputTokens;
  final int cacheReadTokens;
  final int cacheWriteTokens;
  final double cacheHitRate;
  final double estimatedCostUsd;

  factory UsageBucket.fromJson(Map<String, dynamic> json) {
    return UsageBucket(
      turnCount: (json['turnCount'] as num?)?.toInt() ?? 0,
      inputTokens: (json['inputTokens'] as num?)?.toInt() ?? 0,
      outputTokens: (json['outputTokens'] as num?)?.toInt() ?? 0,
      cacheReadTokens: (json['cacheReadTokens'] as num?)?.toInt() ?? 0,
      cacheWriteTokens: (json['cacheWriteTokens'] as num?)?.toInt() ?? 0,
      cacheHitRate: (json['cacheHitRate'] as num?)?.toDouble() ?? 0.0,
      estimatedCostUsd: (json['estimatedCostUsd'] as num?)?.toDouble() ?? 0.0,
    );
  }
}

@immutable
class DailyUsageEntry {
  const DailyUsageEntry({required this.date, required this.bucket});
  final String date;
  final UsageBucket bucket;

  factory DailyUsageEntry.fromJson(Map<String, dynamic> json) => DailyUsageEntry(
        date: json['date'] as String? ?? '',
        bucket: UsageBucket.fromJson(json),
      );
}

@immutable
class ModelUsageEntry {
  const ModelUsageEntry({required this.model, required this.bucket});
  final String model;
  final UsageBucket bucket;

  factory ModelUsageEntry.fromJson(Map<String, dynamic> json) => ModelUsageEntry(
        model: json['model'] as String? ?? 'unknown',
        bucket: UsageBucket.fromJson(json),
      );
}

@immutable
class UsageStatsSnapshot {
  const UsageStatsSnapshot({
    this.today = const UsageBucket(),
    this.total = const UsageBucket(),
    this.range,
    this.rangeDays,
    this.daily = const <DailyUsageEntry>[],
    this.byModel = const <ModelUsageEntry>[],
  });

  final UsageBucket today;
  final UsageBucket total;
  final UsageBucket? range;
  final int? rangeDays;
  final List<DailyUsageEntry> daily;
  final List<ModelUsageEntry> byModel;

  UsageBucket get activeBucket => range ?? total;

  factory UsageStatsSnapshot.fromJson(Map<String, dynamic> json) {
    final rawToday = json['today'];
    final rawTotal = json['total'];
    final rawRange = json['range'];
    final rawDaily = json['daily'];
    final rawByModel = json['byModel'];
    return UsageStatsSnapshot(
      today: rawToday is Map<String, dynamic>
          ? UsageBucket.fromJson(rawToday)
          : const UsageBucket(),
      total: rawTotal is Map<String, dynamic>
          ? UsageBucket.fromJson(rawTotal)
          : const UsageBucket(),
      range: rawRange is Map<String, dynamic>
          ? UsageBucket.fromJson(rawRange)
          : null,
      rangeDays: (json['rangeDays'] as num?)?.toInt(),
      daily: rawDaily is List<dynamic>
          ? rawDaily
              .whereType<Map<String, dynamic>>()
              .map(DailyUsageEntry.fromJson)
              .toList(growable: false)
          : const <DailyUsageEntry>[],
      byModel: rawByModel is List<dynamic>
          ? rawByModel
              .whereType<Map<String, dynamic>>()
              .map(ModelUsageEntry.fromJson)
              .toList(growable: false)
          : const <ModelUsageEntry>[],
    );
  }
}

@immutable
class LlmTestResult {
  const LlmTestResult({
    required this.ok,
    required this.latencyMs,
    this.error,
    this.capabilities = const <String, ProbeCapabilityResult>{},
  });
  final bool ok;
  final int latencyMs;
  final String? error;
  final Map<String, ProbeCapabilityResult> capabilities;

  factory LlmTestResult.fromJson(Map<String, dynamic> json) {
    final caps = <String, ProbeCapabilityResult>{};
    final rawCaps = json['capabilities'];
    if (rawCaps is Map) {
      for (final entry in rawCaps.entries) {
        final key = entry.key?.toString() ?? '';
        final val = entry.value;
        if (key.isEmpty || val is! Map) continue;
        caps[key] = ProbeCapabilityResult.fromJson(Map<String, dynamic>.from(val));
      }
    }
    return LlmTestResult(
      ok: json['ok'] == true,
      latencyMs: (json['latencyMs'] as num?)?.toInt() ?? 0,
      error: json['error'] as String?,
      capabilities: caps,
    );
  }
}

@immutable
class OAuthSessionView {
  const OAuthSessionView({
    required this.sessionId,
    required this.kind,
    required this.providerId,
    required this.status,
    this.authUrl,
    this.instructions,
    this.progressMessage,
    this.needsManualCode = false,
    this.error,
  });

  final String sessionId;
  final String kind;
  final String providerId;

  /// starting / awaiting_auth / exchanging / succeeded / failed / cancelled
  final String status;
  final String? authUrl;
  final String? instructions;
  final String? progressMessage;
  final bool needsManualCode;
  final String? error;

  bool get isTerminal =>
      status == 'succeeded' || status == 'failed' || status == 'cancelled';
  bool get isSucceeded => status == 'succeeded';

  factory OAuthSessionView.fromJson(Map<String, dynamic> json) {
    return OAuthSessionView(
      sessionId: json['sessionId'] as String? ?? '',
      kind: json['kind'] as String? ?? '',
      providerId: json['providerId'] as String? ?? '',
      status: json['status'] as String? ?? 'starting',
      authUrl: json['authUrl'] as String?,
      instructions: json['instructions'] as String?,
      progressMessage: json['progressMessage'] as String?,
      needsManualCode: json['needsManualCode'] == true,
      error: json['error'] as String?,
    );
  }
}

@immutable
class NotificationTestResult {
  const NotificationTestResult({
    this.sentChannels = const <String>[],
    this.failedChannels = const <String>[],
    this.suppressedReason,
  });

  final List<String> sentChannels;
  final List<String> failedChannels;
  final String? suppressedReason;

  factory NotificationTestResult.fromJson(Map<String, dynamic> json) {
    List<String> parseList(Object? raw) => raw is List<dynamic>
        ? raw.whereType<String>().toList(growable: false)
        : const <String>[];
    return NotificationTestResult(
      sentChannels: parseList(json['sentChannels']),
      failedChannels: parseList(json['failedChannels']),
      suppressedReason: json['suppressedReason'] as String?,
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
    this.bridgeUrl = 'http://127.0.0.1:18765',
    this.timeoutMs = 2500,
    this.syncPauseResume = true,
    this.autoStart = true,
    this.command = 'cowatch',
    this.args = const <String>['serve'],
    this.cwd,
    this.startTimeoutMs = 8000,
    this.stopOnEnd = true,
    this.audioRewindEnabled = true,
    this.relayEnabled = true,
    this.relayPollIntervalSec = 10,
    this.relayGridFrames = 9,
    this.relayThreshold = 75,
    this.relayMaxChars = 3600,
    this.proactiveCommentEnabled = false,
    this.proactiveCooldownMin = 2,
  });

  final String bridgeUrl;
  final int timeoutMs;
  final bool syncPauseResume;
  final bool autoStart;
  final String command;
  final List<String> args;
  final String? cwd;
  final int startTimeoutMs;
  final bool stopOnEnd;
  final bool audioRewindEnabled;
  final bool relayEnabled;
  final int relayPollIntervalSec;
  final int relayGridFrames;
  final int relayThreshold;
  final int relayMaxChars;
  final bool proactiveCommentEnabled;
  final int proactiveCooldownMin;

  bool get isBuiltinEngine {
    final cmd = command.trim().toLowerCase();
    final isBuiltinCmd = cmd.isEmpty || cmd == 'cowatch' || cmd == 'in-process';
    if (!isBuiltinCmd) return false;
    final rawUrl = bridgeUrl.trim();
    if (rawUrl.isEmpty) return true;
    final uri = Uri.tryParse(rawUrl);
    final host = uri?.host.trim().toLowerCase() ?? '';
    return host == '127.0.0.1' || host == 'localhost' || host == '::1';
  }

  factory CinemaSettings.fromJson(Map<String, dynamic> json) {
    final rawArgs = json['args'];
    return CinemaSettings(
      bridgeUrl: json['bridgeUrl'] as String? ?? 'http://127.0.0.1:18765',
      timeoutMs: (json['timeoutMs'] as num?)?.toInt() ?? 2500,
      syncPauseResume: json['syncPauseResume'] != false,
      autoStart: json['autoStart'] != false,
      command: json['command'] as String? ?? 'cowatch',
      args: rawArgs is List<dynamic>
          ? rawArgs.whereType<String>().toList(growable: false)
          : const <String>['serve'],
      cwd: (json['cwd'] as String?)?.trim().isNotEmpty == true
          ? (json['cwd'] as String).trim()
          : null,
      startTimeoutMs: (json['startTimeoutMs'] as num?)?.toInt() ?? 8000,
      stopOnEnd: json['stopOnEnd'] != false,
      audioRewindEnabled: json['audioRewindEnabled'] != false,
      relayEnabled: json['relayEnabled'] != false,
      relayPollIntervalSec: (json['relayPollIntervalSec'] as num?)?.toInt() ?? 10,
      relayGridFrames: (json['relayGridFrames'] as num?)?.toInt() ?? 9,
      relayThreshold: (json['relayThreshold'] as num?)?.toInt() ?? 75,
      relayMaxChars: (json['relayMaxChars'] as num?)?.toInt() ?? 3600,
      proactiveCommentEnabled: json['proactiveCommentEnabled'] == true,
      proactiveCooldownMin: (json['proactiveCooldownMin'] as num?)?.toInt() ?? 2,
    );
  }
}

/// 本地伴看采集桥接状态（如 cowatch serve 127.0.0.1:18765）。
@immutable
class CinemaBridgeInfo {
  const CinemaBridgeInfo({
    required this.bridgeUrl,
    required this.configured,
    required this.reachable,
    this.autoStart = false,
    this.canAutoStart = false,
    this.managedByServer = false,
    this.stopOnEnd = true,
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

  final String bridgeUrl;
  final bool configured;
  final bool reachable;
  final bool autoStart;
  final bool canAutoStart;
  final bool managedByServer;
  final bool stopOnEnd;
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

  bool get isInProcess => bridgeUrl.trim().toLowerCase() == 'in-process';

  factory CinemaBridgeInfo.fromJson(Map<String, dynamic> json) {
    final rawHealth = json['health'];
    final health = rawHealth is Map<String, dynamic> ? rawHealth : const <String, dynamic>{};
    return CinemaBridgeInfo(
      bridgeUrl: json['bridgeUrl'] as String? ?? '',
      configured: json['configured'] == true,
      reachable: json['reachable'] == true,
      autoStart: json['autoStart'] == true,
      canAutoStart: json['canAutoStart'] == true,
      managedByServer: json['managedByServer'] == true,
      stopOnEnd: json['stopOnEnd'] != false,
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

/// 聊天时间线内嵌的自主作息/临时闹钟通知卡。
@immutable
class ScheduleCardItem {
  const ScheduleCardItem({
    required this.kind,
    this.alarmId,
    this.at,
    this.atText,
    this.mode,
    this.note,
    this.why,
    this.summaryLines = const <String>[],
    this.dailyCount,
    this.alarmsCount,
    this.dndCount,
    this.triggersCount,
    this.updatedAt = 0,
  });

  final String kind; // add_alarm | update_schedule
  final String? alarmId;
  final int? at;
  final String? atText;
  final String? mode; // chat | solitude
  final String? note;
  final String? why;
  final List<String> summaryLines;
  final int? dailyCount;
  final int? alarmsCount;
  final int? dndCount;
  final int? triggersCount;
  final int updatedAt;

  bool get isAddAlarm => kind == 'add_alarm';
  bool get isSolitude => mode == 'solitude';

  factory ScheduleCardItem.fromJson(Map<String, dynamic> json) {
    final rawLines = json['summaryLines'];
    final lines = rawLines is List<dynamic>
        ? rawLines
            .whereType<String>()
            .map((e) => e.trim())
            .where((e) => e.isNotEmpty)
            .toList(growable: false)
        : const <String>[];
    return ScheduleCardItem(
      kind: (json['kind'] as String? ?? '').trim(),
      alarmId: (json['alarmId'] as String?)?.trim(),
      at: (json['at'] as num?)?.toInt(),
      atText: (json['atText'] as String?)?.trim(),
      mode: (json['mode'] as String?)?.trim(),
      note: (json['note'] as String?)?.trim(),
      why: (json['why'] as String?)?.trim(),
      summaryLines: lines,
      dailyCount: (json['dailyCount'] as num?)?.toInt(),
      alarmsCount: (json['alarmsCount'] as num?)?.toInt(),
      dndCount: (json['dndCount'] as num?)?.toInt(),
      triggersCount: (json['triggersCount'] as num?)?.toInt(),
      updatedAt: (json['updatedAt'] as num?)?.toInt() ?? 0,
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
class IssuedPairCodeView {
  const IssuedPairCodeView({
    required this.code,
    required this.expiresAt,
    required this.urls,
    required this.qrPayload,
  });

  final String code;
  final int expiresAt;
  final List<String> urls;
  final String qrPayload;

  factory IssuedPairCodeView.fromJson(Map<String, dynamic> json) {
    final rawUrls = json['urls'];
    final urls = rawUrls is List<dynamic>
        ? rawUrls.whereType<String>().toList(growable: false)
        : const <String>[];
    return IssuedPairCodeView(
      code: json['code'] as String? ?? '',
      expiresAt: (json['expiresAt'] as num?)?.toInt() ?? 0,
      urls: urls,
      qrPayload: json['qrPayload'] as String? ?? '',
    );
  }
}

@immutable
class SseEventFrame {
  const SseEventFrame({
    required this.event,
    required this.data,
    this.id,
  });

  final String event;
  final Map<String, dynamic> data;
  final String? id;
}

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
class MediaCleanupSettings {
  const MediaCleanupSettings({
    this.enabled = true,
    this.transientTtlHours = 24,
    this.chatMediaTtlDays = 30,
  });

  final bool enabled;
  final int transientTtlHours;
  final int chatMediaTtlDays;

  factory MediaCleanupSettings.fromJson(Map<String, dynamic> json) {
    final rawTransient = (json['transientTtlHours'] as num?)?.toInt();
    final rawChatDays = (json['chatMediaTtlDays'] as num?)?.toInt();
    return MediaCleanupSettings(
      enabled: json['enabled'] != false,
      transientTtlHours: (rawTransient != null && rawTransient >= 0 && rawTransient <= 8760)
          ? rawTransient
          : 24,
      chatMediaTtlDays: (rawChatDays != null && rawChatDays >= 0 && rawChatDays <= 3650)
          ? rawChatDays
          : 30,
    );
  }
}

@immutable
class CloudBackupSettings {
  const CloudBackupSettings({
    this.enabled = false,
    this.targetDir = '',
    this.keepDaily = 7,
    this.keepWeekly = 4,
    this.syncMedia = true,
    this.syncStickers = true,
    this.syncLibrary = false,
  });

  final bool enabled;
  final String targetDir;
  final int keepDaily;
  final int keepWeekly;
  final bool syncMedia;
  final bool syncStickers;
  final bool syncLibrary;

  factory CloudBackupSettings.fromJson(Map<String, dynamic> json) {
    final rawKeepDaily = (json['keepDaily'] as num?)?.toInt();
    final rawKeepWeekly = (json['keepWeekly'] as num?)?.toInt();
    return CloudBackupSettings(
      enabled: json['enabled'] == true,
      targetDir: (json['targetDir'] as String? ?? '').trim(),
      keepDaily: (rawKeepDaily != null && rawKeepDaily >= 1 && rawKeepDaily <= 90)
          ? rawKeepDaily
          : 7,
      keepWeekly: (rawKeepWeekly != null && rawKeepWeekly >= 0 && rawKeepWeekly <= 52)
          ? rawKeepWeekly
          : 4,
      syncMedia: json['syncMedia'] != false,
      syncStickers: json['syncStickers'] != false,
      syncLibrary: json['syncLibrary'] == true,
    );
  }

  Map<String, dynamic> toJson() => <String, dynamic>{
        'enabled': enabled,
        'targetDir': targetDir,
        'keepDaily': keepDaily,
        'keepWeekly': keepWeekly,
        'syncMedia': syncMedia,
        'syncStickers': syncStickers,
        'syncLibrary': syncLibrary,
      };

  @override
  bool operator ==(Object other) =>
      other is CloudBackupSettings &&
      other.enabled == enabled &&
      other.targetDir == targetDir &&
      other.keepDaily == keepDaily &&
      other.keepWeekly == keepWeekly &&
      other.syncMedia == syncMedia &&
      other.syncStickers == syncStickers &&
      other.syncLibrary == syncLibrary;

  @override
  int get hashCode => Object.hash(
        enabled,
        targetDir,
        keepDaily,
        keepWeekly,
        syncMedia,
        syncStickers,
        syncLibrary,
      );
}

@immutable
class BackupSettings {
  const BackupSettings({
    this.cloud = const CloudBackupSettings(),
    this.passphraseConfigured = false,
    this.defaultIcloudDir = '',
  });

  final CloudBackupSettings cloud;
  final bool passphraseConfigured;
  final String defaultIcloudDir;

  factory BackupSettings.fromJson(Map<String, dynamic> json) {
    return BackupSettings(
      cloud: json['cloud'] is Map<String, dynamic>
          ? CloudBackupSettings.fromJson(json['cloud'] as Map<String, dynamic>)
          : const CloudBackupSettings(),
      passphraseConfigured: json['passphraseConfigured'] == true,
      defaultIcloudDir: (json['defaultIcloudDir'] as String? ?? '').trim(),
    );
  }

  @override
  bool operator ==(Object other) =>
      other is BackupSettings &&
      other.cloud == cloud &&
      other.passphraseConfigured == passphraseConfigured &&
      other.defaultIcloudDir == defaultIcloudDir;

  @override
  int get hashCode => Object.hash(cloud, passphraseConfigured, defaultIcloudDir);
}

@immutable
class CloudBackupSnapshotItem {
  const CloudBackupSnapshotItem({
    required this.filename,
    required this.localDay,
    required this.sizeBytes,
    required this.mtimeMs,
    required this.fullPath,
  });

  final String filename;
  final String localDay;
  final int sizeBytes;
  final int mtimeMs;
  final String fullPath;

  factory CloudBackupSnapshotItem.fromJson(Map<String, dynamic> json) {
    return CloudBackupSnapshotItem(
      filename: json['filename'] as String? ?? '',
      localDay: json['localDay'] as String? ?? '',
      sizeBytes: (json['sizeBytes'] as num?)?.toInt() ?? 0,
      mtimeMs: (json['mtimeMs'] as num?)?.toInt() ?? 0,
      fullPath: json['fullPath'] as String? ?? '',
    );
  }
}

@immutable
class CloudBackupLastRun {
  const CloudBackupLastRun({
    required this.ok,
    required this.at,
    this.snapshotFilename,
    this.snapshotBytes,
    this.copiedAssets,
    this.error,
  });

  final bool ok;
  final int at;
  final String? snapshotFilename;
  final int? snapshotBytes;
  final int? copiedAssets;
  final String? error;

  factory CloudBackupLastRun.fromJson(Map<String, dynamic> json) {
    return CloudBackupLastRun(
      ok: json['ok'] == true,
      at: (json['at'] as num?)?.toInt() ?? 0,
      snapshotFilename: json['snapshotFilename'] as String?,
      snapshotBytes: (json['snapshotBytes'] as num?)?.toInt(),
      copiedAssets: (json['copiedAssets'] as num?)?.toInt(),
      error: json['error'] as String?,
    );
  }
}

@immutable
class PendingRestoreSummary {
  const PendingRestoreSummary({
    required this.stagedAt,
    required this.restoredDay,
    required this.instanceId,
    this.restoredItems = const <String>[],
    this.hasAssetsDir = false,
  });

  final int stagedAt;
  final String restoredDay;
  final String instanceId;
  final List<String> restoredItems;
  final bool hasAssetsDir;

  factory PendingRestoreSummary.fromJson(Map<String, dynamic> json) {
    final items = json['restoredItems'];
    return PendingRestoreSummary(
      stagedAt: (json['stagedAt'] as num?)?.toInt() ?? 0,
      restoredDay: json['restoredDay'] as String? ?? '',
      instanceId: json['instanceId'] as String? ?? '',
      restoredItems: items is List<dynamic>
          ? items.whereType<String>().toList(growable: false)
          : const <String>[],
      hasAssetsDir: json['hasAssetsDir'] == true,
    );
  }
}

@immutable
class CloudBackupStatusView {
  const CloudBackupStatusView({
    this.enabled = false,
    this.passphraseConfigured = false,
    this.configuredTargetDir = '',
    this.defaultIcloudDir = '',
    this.resolvedRootDir = '',
    this.targetDirExists = false,
    this.targetDirWritable = false,
    this.localSqliteBackupCount = 0,
    this.snapshots = const <CloudBackupSnapshotItem>[],
    this.pendingRestore,
    this.lastRun,
  });

  final bool enabled;
  final bool passphraseConfigured;
  final String configuredTargetDir;
  final String defaultIcloudDir;
  final String resolvedRootDir;
  final bool targetDirExists;
  final bool targetDirWritable;
  final int localSqliteBackupCount;
  final List<CloudBackupSnapshotItem> snapshots;
  final PendingRestoreSummary? pendingRestore;
  final CloudBackupLastRun? lastRun;

  factory CloudBackupStatusView.fromJson(Map<String, dynamic> json) {
    final rawSnapshots = json['snapshots'];
    return CloudBackupStatusView(
      enabled: json['enabled'] == true,
      passphraseConfigured: json['passphraseConfigured'] == true,
      configuredTargetDir: json['configuredTargetDir'] as String? ?? '',
      defaultIcloudDir: json['defaultIcloudDir'] as String? ?? '',
      resolvedRootDir: json['resolvedRootDir'] as String? ?? '',
      targetDirExists: json['targetDirExists'] == true,
      targetDirWritable: json['targetDirWritable'] == true,
      localSqliteBackupCount: (json['localSqliteBackupCount'] as num?)?.toInt() ?? 0,
      snapshots: rawSnapshots is List<dynamic>
          ? rawSnapshots
              .whereType<Map<String, dynamic>>()
              .map(CloudBackupSnapshotItem.fromJson)
              .toList(growable: false)
          : const <CloudBackupSnapshotItem>[],
      pendingRestore: json['pendingRestore'] is Map<String, dynamic>
          ? PendingRestoreSummary.fromJson(json['pendingRestore'] as Map<String, dynamic>)
          : null,
      lastRun: json['lastRun'] is Map<String, dynamic>
          ? CloudBackupLastRun.fromJson(json['lastRun'] as Map<String, dynamic>)
          : null,
    );
  }
}

@immutable
class CloudBackupRunResult {
  const CloudBackupRunResult({
    required this.ok,
    required this.dryRun,
    required this.targetRootDir,
    required this.snapshotFilename,
    required this.snapshotPath,
    required this.snapshotBytes,
    required this.localDay,
    required this.createdAt,
    this.removedSnapshots = const <String>[],
    this.copiedFiles = 0,
    this.skippedFiles = 0,
    this.copiedBytes = 0,
  });

  final bool ok;
  final bool dryRun;
  final String targetRootDir;
  final String snapshotFilename;
  final String snapshotPath;
  final int snapshotBytes;
  final String localDay;
  final int createdAt;
  final List<String> removedSnapshots;
  final int copiedFiles;
  final int skippedFiles;
  final int copiedBytes;

  factory CloudBackupRunResult.fromJson(Map<String, dynamic> json) {
    final assets = json['assets'] is Map<String, dynamic>
        ? json['assets'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final removed = json['removedSnapshots'];
    return CloudBackupRunResult(
      ok: json['ok'] == true,
      dryRun: json['dryRun'] == true,
      targetRootDir: json['targetRootDir'] as String? ?? '',
      snapshotFilename: json['snapshotFilename'] as String? ?? '',
      snapshotPath: json['snapshotPath'] as String? ?? '',
      snapshotBytes: (json['snapshotBytes'] as num?)?.toInt() ?? 0,
      localDay: json['localDay'] as String? ?? '',
      createdAt: (json['createdAt'] as num?)?.toInt() ?? 0,
      removedSnapshots: removed is List<dynamic>
          ? removed.whereType<String>().toList(growable: false)
          : const <String>[],
      copiedFiles: (assets['copiedFiles'] as num?)?.toInt() ?? 0,
      skippedFiles: (assets['skippedFiles'] as num?)?.toInt() ?? 0,
      copiedBytes: (assets['copiedBytes'] as num?)?.toInt() ?? 0,
    );
  }
}

@immutable
class BackupExportResult {
  const BackupExportResult({required this.filename, required this.bytes});

  final String filename;
  final List<int> bytes;
}

@immutable
class BackupImportResult {
  const BackupImportResult({
    required this.ok,
    required this.restoredDay,
    required this.instanceId,
    required this.restoredItems,
    required this.restoredAssetFiles,
    required this.restartRecommended,
    this.staged = false,
    this.restartRequired = false,
  });

  final bool ok;
  final String restoredDay;
  final String instanceId;
  final List<String> restoredItems;
  final int restoredAssetFiles;
  final bool restartRecommended;
  final bool staged;
  final bool restartRequired;

  factory BackupImportResult.fromJson(Map<String, dynamic> json) {
    final items = json['restoredItems'];
    return BackupImportResult(
      ok: json['ok'] == true,
      restoredDay: json['restoredDay'] as String? ?? '',
      instanceId: json['instanceId'] as String? ?? '',
      restoredItems: items is List<dynamic>
          ? items.whereType<String>().toList(growable: false)
          : const <String>[],
      restoredAssetFiles: (json['restoredAssetFiles'] as num?)?.toInt() ?? 0,
      restartRecommended: json['restartRecommended'] != false,
      staged: json['staged'] == true,
      restartRequired: json['restartRequired'] == true,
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
