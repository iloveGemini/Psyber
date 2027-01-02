import 'package:flutter/foundation.dart';

import '../../features/space/space_models.dart';

export 'diagnostics_models.dart';

part 'models_chat.dart';
part 'models_settings.dart';
part 'models_cinema.dart';
part 'models_music.dart';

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
