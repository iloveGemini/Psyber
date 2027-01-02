part of 'models.dart';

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
    this.maxInlineVideoDurationSec,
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
  /// 原生视频直传软时长上限（秒，范围 1..600；缺省回落 90）
  final int? maxInlineVideoDurationSec;

  double get effectiveMaxInlineVideoDurationSec =>
      (maxInlineVideoDurationSec ?? 90).clamp(1, 600).toDouble();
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
      maxInlineVideoDurationSec: maxInlineVideoDurationSec,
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
    final rawMaxVideoSec = llm['maxInlineVideoDurationSec'];
    final maxInlineVideoDurationSec =
        rawMaxVideoSec is num && rawMaxVideoSec.isFinite && rawMaxVideoSec >= 1 && rawMaxVideoSec <= 600
            ? rawMaxVideoSec.toInt()
            : null;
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
      maxInlineVideoDurationSec: maxInlineVideoDurationSec,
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
class UsageBucket {
  const UsageBucket({
    this.turnCount = 0,
    int? callCount,
    this.inputTokens = 0,
    this.outputTokens = 0,
    this.cacheReadTokens = 0,
    this.cacheWriteTokens = 0,
    this.cacheHitRate = 0.0,
    this.estimatedCostUsd = 0.0,
  }) : callCount = callCount ?? turnCount;

  final int turnCount;
  final int callCount;
  final int inputTokens;
  final int outputTokens;
  final int cacheReadTokens;
  final int cacheWriteTokens;
  final double cacheHitRate;
  final double estimatedCostUsd;

  factory UsageBucket.fromJson(Map<String, dynamic> json) {
    final turnCount = (json['turnCount'] as num?)?.toInt() ?? 0;
    final callCount = (json['callCount'] as num?)?.toInt() ?? turnCount;
    return UsageBucket(
      turnCount: turnCount,
      callCount: callCount,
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
class UsagePurposeEntry {
  const UsagePurposeEntry({required this.purpose, required this.bucket});
  final String purpose;
  final UsageBucket bucket;

  factory UsagePurposeEntry.fromJson(Map<String, dynamic> json) {
    final rawBucket = json['bucket'];
    return UsagePurposeEntry(
      purpose: json['purpose'] as String? ?? 'unknown',
      bucket: rawBucket is Map<String, dynamic>
          ? UsageBucket.fromJson(rawBucket)
          : (rawBucket is Map
              ? UsageBucket.fromJson(Map<String, dynamic>.from(rawBucket))
              : UsageBucket.fromJson(json)),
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
    this.scope = 'chat',
    this.unit = 'turns',
    this.coverageSince,
    this.today = const UsageBucket(),
    this.total = const UsageBucket(),
    this.range,
    this.rangeDays,
    this.daily = const <DailyUsageEntry>[],
    this.byModel = const <ModelUsageEntry>[],
    this.byPurpose = const <UsagePurposeEntry>[],
  });

  final String scope;
  final String unit;
  final int? coverageSince;
  final UsageBucket today;
  final UsageBucket total;
  final UsageBucket? range;
  final int? rangeDays;
  final List<DailyUsageEntry> daily;
  final List<ModelUsageEntry> byModel;
  final List<UsagePurposeEntry> byPurpose;

  UsageBucket get activeBucket => range ?? total;

  factory UsageStatsSnapshot.fromJson(Map<String, dynamic> json) {
    final rawToday = json['today'];
    final rawTotal = json['total'];
    final rawRange = json['range'];
    final rawDaily = json['daily'];
    final rawByModel = json['byModel'];
    final rawByPurpose = json['byPurpose'];
    final scope = json['scope'] as String? ?? 'chat';
    return UsageStatsSnapshot(
      scope: scope,
      unit: json['unit'] as String? ?? (scope == 'all' ? 'calls' : 'turns'),
      coverageSince: (json['coverageSince'] as num?)?.toInt(),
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
      byPurpose: rawByPurpose is List<dynamic>
          ? rawByPurpose
              .whereType<Map<String, dynamic>>()
              .map(UsagePurposeEntry.fromJson)
              .toList(growable: false)
          : const <UsagePurposeEntry>[],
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
