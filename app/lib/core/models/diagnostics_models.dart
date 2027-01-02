import 'package:flutter/foundation.dart';

Map<String, dynamic> _asMap(Object? raw) {
  if (raw is Map<String, dynamic>) return raw;
  if (raw is Map) return Map<String, dynamic>.from(raw);
  return const <String, dynamic>{};
}

List<Map<String, dynamic>> _asMapList(Object? raw) {
  if (raw is! List<dynamic>) return const <Map<String, dynamic>>[];
  return raw
      .whereType<Map<dynamic, dynamic>>()
      .map((e) => e is Map<String, dynamic> ? e : Map<String, dynamic>.from(e))
      .toList(growable: false);
}

int _asInt(Object? raw, [int fallback = 0]) =>
    raw is num ? raw.toInt() : fallback;

int? _asOptInt(Object? raw) => raw is num ? raw.toInt() : null;

double _asDouble(Object? raw, [double fallback = 0.0]) =>
    raw is num ? raw.toDouble() : fallback;

@immutable
class DiagnosticsHealthCheck {
  const DiagnosticsHealthCheck({
    required this.id,
    required this.label,
    required this.status,
    required this.summary,
    required this.hint,
  });

  final String id;
  final String label;

  /// ok | warn | error
  final String status;
  final String summary;
  final String hint;

  factory DiagnosticsHealthCheck.fromJson(Map<String, dynamic> json) =>
      DiagnosticsHealthCheck(
        id: json['id'] as String? ?? '',
        label: json['label'] as String? ?? '',
        status: json['status'] as String? ?? 'ok',
        summary: json['summary'] as String? ?? '',
        hint: json['hint'] as String? ?? '',
      );
}

@immutable
class DiagnosticsProcessStats {
  const DiagnosticsProcessStats({
    this.uptimeSec = 0,
    this.pid = 0,
    this.rssBytes = 0,
    this.heapUsedBytes = 0,
    this.eventLoopLagP95Ms = 0,
    this.uncaughtExceptions = 0,
    this.unhandledRejections = 0,
    this.droppedLogCount = 0,
    this.telemetryWriteErrors = 0,
  });

  final int uptimeSec;
  final int pid;
  final int rssBytes;
  final int heapUsedBytes;
  final int eventLoopLagP95Ms;
  final int uncaughtExceptions;
  final int unhandledRejections;
  final int droppedLogCount;
  final int telemetryWriteErrors;

  factory DiagnosticsProcessStats.fromJson(Map<String, dynamic> json) =>
      DiagnosticsProcessStats(
        uptimeSec: _asInt(json['uptimeSec']),
        pid: _asInt(json['pid']),
        rssBytes: _asInt(json['rssBytes']),
        heapUsedBytes: _asInt(json['heapUsedBytes']),
        eventLoopLagP95Ms: _asInt(json['eventLoopLagP95Ms']),
        uncaughtExceptions: _asInt(json['uncaughtExceptions']),
        unhandledRejections: _asInt(json['unhandledRejections']),
        droppedLogCount: _asInt(json['droppedLogCount']),
        telemetryWriteErrors: _asInt(json['telemetryWriteErrors']),
      );
}

@immutable
class DiagnosticsStorageStats {
  const DiagnosticsStorageStats({
    this.sqliteBytes = 0,
    this.walBytes = 0,
    this.eventsCount = 0,
    this.mediaBytes = 0,
    this.mediaAssetCount = 0,
    this.logsBytes = 0,
    this.lastLocalBackupAt,
    this.lastLocalBackupStatus = 'none',
    this.lastCloudBackupAt,
    this.lastCloudBackupStatus = 'none',
    this.consecutiveBackupFailures = 0,
    this.memoryGitDirty = false,
    this.memoryGitIndexLock = false,
  });

  final int sqliteBytes;
  final int walBytes;
  final int eventsCount;
  final int mediaBytes;
  final int mediaAssetCount;
  final int logsBytes;
  final int? lastLocalBackupAt;
  final String lastLocalBackupStatus;
  final int? lastCloudBackupAt;
  final String lastCloudBackupStatus;
  final int consecutiveBackupFailures;
  final bool memoryGitDirty;
  final bool memoryGitIndexLock;

  factory DiagnosticsStorageStats.fromJson(Map<String, dynamic> json) =>
      DiagnosticsStorageStats(
        sqliteBytes: _asInt(json['sqliteBytes']),
        walBytes: _asInt(json['walBytes']),
        eventsCount: _asInt(json['eventsCount']),
        mediaBytes: _asInt(json['mediaBytes']),
        mediaAssetCount: _asInt(json['mediaAssetCount']),
        logsBytes: _asInt(json['logsBytes']),
        lastLocalBackupAt: _asOptInt(json['lastLocalBackupAt']),
        lastLocalBackupStatus: json['lastLocalBackupStatus'] as String? ?? 'none',
        lastCloudBackupAt: _asOptInt(json['lastCloudBackupAt']),
        lastCloudBackupStatus: json['lastCloudBackupStatus'] as String? ?? 'none',
        consecutiveBackupFailures: _asInt(json['consecutiveBackupFailures']),
        memoryGitDirty: json['memoryGitDirty'] == true,
        memoryGitIndexLock: json['memoryGitIndexLock'] == true,
      );
}

@immutable
class DiagnosticsCursorLag {
  const DiagnosticsCursorLag({
    this.lagItems = 0,
    this.lagHours = 0,
    this.lastUpdatedAt,
  });

  final int lagItems;
  final double lagHours;
  final int? lastUpdatedAt;

  factory DiagnosticsCursorLag.fromJson(Map<String, dynamic> json) =>
      DiagnosticsCursorLag(
        lagItems: _asInt(json['lagItems']),
        lagHours: _asDouble(json['lagHours']),
        lastUpdatedAt: _asOptInt(json['lastUpdatedAt']),
      );
}

@immutable
class DiagnosticsMemoryDowngrades {
  const DiagnosticsMemoryDowngrades({
    this.embeddingDegraded = 0,
    this.decisionErrors = 0,
    this.radarSkips = 0,
    this.unexpectedCacheMisses = 0,
  });

  final int embeddingDegraded;
  final int decisionErrors;
  final int radarSkips;
  final int unexpectedCacheMisses;

  factory DiagnosticsMemoryDowngrades.fromJson(Map<String, dynamic> json) =>
      DiagnosticsMemoryDowngrades(
        embeddingDegraded: _asInt(json['embeddingDegraded']),
        decisionErrors: _asInt(json['decisionErrors']),
        radarSkips: _asInt(json['radarSkips']),
        unexpectedCacheMisses: _asInt(json['unexpectedCacheMisses']),
      );
}

@immutable
class DiagnosticsMemoryStats {
  const DiagnosticsMemoryStats({
    this.activeCardsCount = 0,
    int? eligibleCardsCount,
    this.vectorCoveredCount = 0,
    this.vectorCoverageRate = 0,
    this.frontmatterErrorCount = 0,
    this.disputedCardsCount = 0,
    this.embeddingConfigured = false,
    this.dailyWrapupLag = const DiagnosticsCursorLag(),
    this.bedtimeLag = const DiagnosticsCursorLag(),
    this.reflectDailyLag = const DiagnosticsCursorLag(),
    this.reflectWeeklyLag = const DiagnosticsCursorLag(),
    this.downgrades24h = const DiagnosticsMemoryDowngrades(),
  }) : eligibleCardsCount = eligibleCardsCount ?? activeCardsCount;

  final int activeCardsCount;
  final int eligibleCardsCount;
  final int vectorCoveredCount;
  final double vectorCoverageRate;
  final int frontmatterErrorCount;
  final int disputedCardsCount;
  final bool embeddingConfigured;
  final DiagnosticsCursorLag dailyWrapupLag;
  final DiagnosticsCursorLag bedtimeLag;
  final DiagnosticsCursorLag reflectDailyLag;
  final DiagnosticsCursorLag reflectWeeklyLag;
  final DiagnosticsMemoryDowngrades downgrades24h;

  factory DiagnosticsMemoryStats.fromJson(Map<String, dynamic> json) {
    final lag = _asMap(json['cursorLag']);
    final activeCardsCount = _asInt(json['activeCardsCount']);
    final eligibleCardsCount =
        _asOptInt(json['eligibleCardsCount']) ?? activeCardsCount;
    return DiagnosticsMemoryStats(
      activeCardsCount: activeCardsCount,
      eligibleCardsCount: eligibleCardsCount,
      vectorCoveredCount: _asInt(json['vectorCoveredCount']),
      vectorCoverageRate: _asDouble(json['vectorCoverageRate']),
      frontmatterErrorCount: _asInt(json['frontmatterErrorCount']),
      disputedCardsCount: _asInt(json['disputedCardsCount']),
      embeddingConfigured: json['embeddingConfigured'] == true,
      dailyWrapupLag: DiagnosticsCursorLag.fromJson(_asMap(lag['daily_wrapup'])),
      bedtimeLag: DiagnosticsCursorLag.fromJson(_asMap(lag['bedtime'])),
      reflectDailyLag: DiagnosticsCursorLag.fromJson(_asMap(lag['reflect_daily'])),
      reflectWeeklyLag: DiagnosticsCursorLag.fromJson(_asMap(lag['reflect_weekly'])),
      downgrades24h:
          DiagnosticsMemoryDowngrades.fromJson(_asMap(json['downgrades24h'])),
    );
  }
}

@immutable
class DiagnosticsLlmPurposeStat {
  const DiagnosticsLlmPurposeStat({
    required this.purpose,
    this.calls = 0,
    this.errors = 0,
    this.fallbacks = 0,
    this.avgDurationMs = 0,
    this.inputTokens = 0,
    this.outputTokens = 0,
    this.cacheReadTokens = 0,
    this.estimatedCostUsd = 0,
  });

  final String purpose;
  final int calls;
  final int errors;
  final int fallbacks;
  final double avgDurationMs;
  final int inputTokens;
  final int outputTokens;
  final int cacheReadTokens;
  final double estimatedCostUsd;

  factory DiagnosticsLlmPurposeStat.fromJson(Map<String, dynamic> json) =>
      DiagnosticsLlmPurposeStat(
        purpose: json['purpose'] as String? ?? 'unknown',
        calls: _asInt(json['calls']),
        errors: _asInt(json['errors']),
        fallbacks: _asInt(json['fallbacks']),
        avgDurationMs: _asDouble(json['avgDurationMs']),
        inputTokens: _asInt(json['inputTokens']),
        outputTokens: _asInt(json['outputTokens']),
        cacheReadTokens: _asInt(json['cacheReadTokens']),
        estimatedCostUsd: _asDouble(json['estimatedCostUsd']),
      );
}

@immutable
class DiagnosticsLlmSlotStat {
  const DiagnosticsLlmSlotStat({
    required this.slot,
    this.calls = 0,
    this.errors = 0,
    this.fallbacks = 0,
    this.avgDurationMs = 0,
  });

  final String slot;
  final int calls;
  final int errors;
  final int fallbacks;
  final double avgDurationMs;

  factory DiagnosticsLlmSlotStat.fromJson(Map<String, dynamic> json) =>
      DiagnosticsLlmSlotStat(
        slot: json['slot'] as String? ?? 'unknown',
        calls: _asInt(json['calls']),
        errors: _asInt(json['errors']),
        fallbacks: _asInt(json['fallbacks']),
        avgDurationMs: _asDouble(json['avgDurationMs']),
      );
}

@immutable
class DiagnosticsLlmModelStat {
  const DiagnosticsLlmModelStat({
    required this.provider,
    required this.model,
    this.calls = 0,
    this.errors = 0,
    this.errorRate = 0,
    this.avgDurationMs = 0,
    this.avgTtftMs,
    this.estimatedCostUsd = 0,
  });

  final String provider;
  final String model;
  final int calls;
  final int errors;
  final double errorRate;
  final double avgDurationMs;
  final double? avgTtftMs;
  final double estimatedCostUsd;

  factory DiagnosticsLlmModelStat.fromJson(Map<String, dynamic> json) =>
      DiagnosticsLlmModelStat(
        provider: json['provider'] as String? ?? 'unknown',
        model: json['model'] as String? ?? 'unknown',
        calls: _asInt(json['calls']),
        errors: _asInt(json['errors']),
        errorRate: _asDouble(json['errorRate']),
        avgDurationMs: _asDouble(json['avgDurationMs']),
        avgTtftMs: json['avgTtftMs'] is num
            ? (json['avgTtftMs'] as num).toDouble()
            : null,
        estimatedCostUsd: _asDouble(json['estimatedCostUsd']),
      );
}

@immutable
class DiagnosticsLlmStats {
  const DiagnosticsLlmStats({
    this.totalCalls = 0,
    this.errorCount = 0,
    this.errorRate = 0,
    this.fallbackCount = 0,
    this.unexpectedCacheMisses = 0,
    this.avgTtftMs,
    this.p95TtftMs,
    this.byPurpose = const <DiagnosticsLlmPurposeStat>[],
    this.bySlot = const <DiagnosticsLlmSlotStat>[],
    this.byProviderModel = const <DiagnosticsLlmModelStat>[],
  });

  final int totalCalls;
  final int errorCount;
  final double errorRate;
  final int fallbackCount;
  final int unexpectedCacheMisses;
  final double? avgTtftMs;
  final double? p95TtftMs;
  final List<DiagnosticsLlmPurposeStat> byPurpose;
  final List<DiagnosticsLlmSlotStat> bySlot;
  final List<DiagnosticsLlmModelStat> byProviderModel;

  factory DiagnosticsLlmStats.fromJson(Map<String, dynamic> json) =>
      DiagnosticsLlmStats(
        totalCalls: _asInt(json['totalCalls']),
        errorCount: _asInt(json['errorCount']),
        errorRate: _asDouble(json['errorRate']),
        fallbackCount: _asInt(json['fallbackCount']),
        unexpectedCacheMisses: _asInt(json['unexpectedCacheMisses']),
        avgTtftMs: json['avgTtftMs'] is num
            ? (json['avgTtftMs'] as num).toDouble()
            : null,
        p95TtftMs: json['p95TtftMs'] is num
            ? (json['p95TtftMs'] as num).toDouble()
            : null,
        byPurpose: _asMapList(json['byPurpose'])
            .map(DiagnosticsLlmPurposeStat.fromJson)
            .toList(growable: false),
        bySlot: _asMapList(json['bySlot'])
            .map(DiagnosticsLlmSlotStat.fromJson)
            .toList(growable: false),
        byProviderModel: _asMapList(json['byProviderModel'])
            .map(DiagnosticsLlmModelStat.fromJson)
            .toList(growable: false),
      );
}

@immutable
class DiagnosticsLatencyPair {
  const DiagnosticsLatencyPair({this.avgMs, this.p95Ms});
  final double? avgMs;
  final double? p95Ms;

  factory DiagnosticsLatencyPair.fromJson(Map<String, dynamic> json) =>
      DiagnosticsLatencyPair(
        avgMs: json['avgMs'] is num ? (json['avgMs'] as num).toDouble() : null,
        p95Ms: json['p95Ms'] is num ? (json['p95Ms'] as num).toDouble() : null,
      );
}

@immutable
class DiagnosticsTurnLatency {
  const DiagnosticsTurnLatency({
    this.turnCount = 0,
    this.silentCount = 0,
    this.total = const DiagnosticsLatencyPair(),
    this.lockWaitMs = const DiagnosticsLatencyPair(),
    this.recallMs = const DiagnosticsLatencyPair(),
    this.assembleMs = const DiagnosticsLatencyPair(),
    this.mediaPrepMs = const DiagnosticsLatencyPair(),
    this.ttftMs = const DiagnosticsLatencyPair(),
    this.llmTotalMs = const DiagnosticsLatencyPair(),
    this.toolsTotalMs = const DiagnosticsLatencyPair(),
    this.persistMs = const DiagnosticsLatencyPair(),
  });

  final int turnCount;
  final int silentCount;
  final DiagnosticsLatencyPair total;
  final DiagnosticsLatencyPair lockWaitMs;
  final DiagnosticsLatencyPair recallMs;
  final DiagnosticsLatencyPair assembleMs;
  final DiagnosticsLatencyPair mediaPrepMs;
  final DiagnosticsLatencyPair ttftMs;
  final DiagnosticsLatencyPair llmTotalMs;
  final DiagnosticsLatencyPair toolsTotalMs;
  final DiagnosticsLatencyPair persistMs;

  factory DiagnosticsTurnLatency.fromJson(Map<String, dynamic> json) =>
      DiagnosticsTurnLatency(
        turnCount: _asInt(json['turnCount']),
        silentCount: _asInt(json['silentCount']),
        total: DiagnosticsLatencyPair.fromJson(_asMap(json['total'])),
        lockWaitMs: DiagnosticsLatencyPair.fromJson(_asMap(json['lockWaitMs'])),
        recallMs: DiagnosticsLatencyPair.fromJson(_asMap(json['recallMs'])),
        assembleMs: DiagnosticsLatencyPair.fromJson(_asMap(json['assembleMs'])),
        mediaPrepMs: DiagnosticsLatencyPair.fromJson(_asMap(json['mediaPrepMs'])),
        ttftMs: DiagnosticsLatencyPair.fromJson(_asMap(json['ttftMs'])),
        llmTotalMs: DiagnosticsLatencyPair.fromJson(_asMap(json['llmTotalMs'])),
        toolsTotalMs: DiagnosticsLatencyPair.fromJson(_asMap(json['toolsTotalMs'])),
        persistMs: DiagnosticsLatencyPair.fromJson(_asMap(json['persistMs'])),
      );
}

@immutable
class DiagnosticsJobStat {
  const DiagnosticsJobStat({
    required this.name,
    this.total = 0,
    this.ok = 0,
    this.failed = 0,
    this.skipped = 0,
    this.degraded = 0,
    this.lastRunAt,
    this.lastStatus,
    this.lastDurationMs,
    this.consecutiveFailures = 0,
  });

  final String name;
  final int total;
  final int ok;
  final int failed;
  final int skipped;
  final int degraded;
  final int? lastRunAt;
  final String? lastStatus;
  final int? lastDurationMs;
  final int consecutiveFailures;

  factory DiagnosticsJobStat.fromJson(Map<String, dynamic> json) =>
      DiagnosticsJobStat(
        name: json['name'] as String? ?? 'unknown',
        total: _asInt(json['total']),
        ok: _asInt(json['ok']),
        failed: _asInt(json['failed']),
        skipped: _asInt(json['skipped']),
        degraded: _asInt(json['degraded']),
        lastRunAt: _asOptInt(json['lastRunAt']),
        lastStatus: json['lastStatus'] as String?,
        lastDurationMs: _asOptInt(json['lastDurationMs']),
        consecutiveFailures: _asInt(json['consecutiveFailures']),
      );
}

@immutable
class DiagnosticsToolStat {
  const DiagnosticsToolStat({
    required this.name,
    this.total = 0,
    this.failed = 0,
    this.blocked = 0,
    this.avgDurationMs = 0,
    this.p95DurationMs = 0,
    this.failRate = 0,
  });

  final String name;
  final int total;
  final int failed;
  final int blocked;
  final double avgDurationMs;
  final double p95DurationMs;
  final double failRate;

  factory DiagnosticsToolStat.fromJson(Map<String, dynamic> json) =>
      DiagnosticsToolStat(
        name: json['name'] as String? ?? 'unknown',
        total: _asInt(json['total']),
        failed: _asInt(json['failed']),
        blocked: _asInt(json['blocked']),
        avgDurationMs: _asDouble(json['avgDurationMs']),
        p95DurationMs: _asDouble(json['p95DurationMs']),
        failRate: _asDouble(json['failRate']),
      );
}

@immutable
class DiagnosticsNamedCount {
  const DiagnosticsNamedCount({required this.label, required this.count});
  final String label;
  final int count;
}

@immutable
class DiagnosticsNotificationStats {
  const DiagnosticsNotificationStats({
    this.total = 0,
    this.sentCount = 0,
    this.failedCount = 0,
    this.suppressedCount = 0,
    this.failedChannels = const <DiagnosticsNamedCount>[],
    this.suppressedReasons = const <DiagnosticsNamedCount>[],
  });

  final int total;
  final int sentCount;
  final int failedCount;
  final int suppressedCount;
  final List<DiagnosticsNamedCount> failedChannels;
  final List<DiagnosticsNamedCount> suppressedReasons;

  factory DiagnosticsNotificationStats.fromJson(Map<String, dynamic> json) =>
      DiagnosticsNotificationStats(
        total: _asInt(json['total']),
        sentCount: _asInt(json['sentCount']),
        failedCount: _asInt(json['failedCount']),
        suppressedCount: _asInt(json['suppressedCount']),
        failedChannels: _asMapList(json['failedChannels'])
            .map(
              (e) => DiagnosticsNamedCount(
                label: e['channel'] as String? ?? 'unknown',
                count: _asInt(e['count']),
              ),
            )
            .toList(growable: false),
        suppressedReasons: _asMapList(json['suppressedReasons'])
            .map(
              (e) => DiagnosticsNamedCount(
                label: e['reason'] as String? ?? 'unknown',
                count: _asInt(e['count']),
              ),
            )
            .toList(growable: false),
      );
}

@immutable
class DiagnosticsUpstreamStat {
  const DiagnosticsUpstreamStat({
    required this.name,
    this.total = 0,
    this.rateLimited = 0,
    this.errors = 0,
    this.recoveries = 0,
    this.lastStatus,
    this.lastAt,
  });

  final String name;
  final int total;
  final int rateLimited;
  final int errors;
  final int recoveries;
  final String? lastStatus;
  final int? lastAt;

  factory DiagnosticsUpstreamStat.fromJson(Map<String, dynamic> json) =>
      DiagnosticsUpstreamStat(
        name: json['name'] as String? ?? 'unknown',
        total: _asInt(json['total']),
        rateLimited: _asInt(json['rateLimited']),
        errors: _asInt(json['errors']),
        recoveries: _asInt(json['recoveries']),
        lastStatus: json['lastStatus'] as String?,
        lastAt: _asOptInt(json['lastAt']),
      );
}

@immutable
class DiagnosticsMcpServerStat {
  const DiagnosticsMcpServerStat({
    required this.id,
    this.enabled = false,
    this.status = 'disabled',
    this.restartCount = 0,
  });

  final String id;
  final bool enabled;
  final String status;
  final int restartCount;

  factory DiagnosticsMcpServerStat.fromJson(Map<String, dynamic> json) =>
      DiagnosticsMcpServerStat(
        id: json['id'] as String? ?? '',
        enabled: json['enabled'] == true,
        status: json['status'] as String? ?? 'disabled',
        restartCount: _asInt(json['restartCount']),
      );
}

@immutable
class DiagnosticsConnectionsStats {
  const DiagnosticsConnectionsStats({
    this.sseOnlineTotal = 0,
    this.sseForeground = 0,
    this.sseBackground = 0,
    this.syncResetCount = 0,
    this.mcpServers = const <DiagnosticsMcpServerStat>[],
    this.cowatchActive = false,
    this.cowatchRecoveries = 0,
  });

  final int sseOnlineTotal;
  final int sseForeground;
  final int sseBackground;
  final int syncResetCount;
  final List<DiagnosticsMcpServerStat> mcpServers;
  final bool cowatchActive;
  final int cowatchRecoveries;

  factory DiagnosticsConnectionsStats.fromJson(Map<String, dynamic> json) =>
      DiagnosticsConnectionsStats(
        sseOnlineTotal: _asInt(json['sseOnlineTotal']),
        sseForeground: _asInt(json['sseForeground']),
        sseBackground: _asInt(json['sseBackground']),
        syncResetCount: _asInt(json['syncResetCount']),
        mcpServers: _asMapList(json['mcpServers'])
            .map(DiagnosticsMcpServerStat.fromJson)
            .toList(growable: false),
        cowatchActive: json['cowatchActive'] == true,
        cowatchRecoveries: _asInt(json['cowatchRecoveries']),
      );
}

@immutable
class DiagnosticsSummary {
  const DiagnosticsSummary({
    this.generatedAt = 0,
    this.rangeDays = 7,
    this.overallStatus = 'ok',
    this.checks = const <DiagnosticsHealthCheck>[],
    this.process = const DiagnosticsProcessStats(),
    this.storage = const DiagnosticsStorageStats(),
    this.memory = const DiagnosticsMemoryStats(),
    this.llm = const DiagnosticsLlmStats(),
    this.turnLatency = const DiagnosticsTurnLatency(),
    this.jobs = const <DiagnosticsJobStat>[],
    this.tools = const <DiagnosticsToolStat>[],
    this.notifications = const DiagnosticsNotificationStats(),
    this.upstream = const <DiagnosticsUpstreamStat>[],
    this.connections = const DiagnosticsConnectionsStats(),
  });

  final int generatedAt;
  final int rangeDays;

  /// ok | warn | error
  final String overallStatus;
  final List<DiagnosticsHealthCheck> checks;
  final DiagnosticsProcessStats process;
  final DiagnosticsStorageStats storage;
  final DiagnosticsMemoryStats memory;
  final DiagnosticsLlmStats llm;
  final DiagnosticsTurnLatency turnLatency;
  final List<DiagnosticsJobStat> jobs;
  final List<DiagnosticsToolStat> tools;
  final DiagnosticsNotificationStats notifications;
  final List<DiagnosticsUpstreamStat> upstream;
  final DiagnosticsConnectionsStats connections;

  factory DiagnosticsSummary.fromJson(Map<String, dynamic> json) =>
      DiagnosticsSummary(
        generatedAt: _asInt(json['generatedAt']),
        rangeDays: _asInt(json['rangeDays'], 7),
        overallStatus: json['overallStatus'] as String? ?? 'ok',
        checks: _asMapList(json['checks'])
            .map(DiagnosticsHealthCheck.fromJson)
            .toList(growable: false),
        process: DiagnosticsProcessStats.fromJson(_asMap(json['process'])),
        storage: DiagnosticsStorageStats.fromJson(_asMap(json['storage'])),
        memory: DiagnosticsMemoryStats.fromJson(_asMap(json['memory'])),
        llm: DiagnosticsLlmStats.fromJson(_asMap(json['llm'])),
        turnLatency:
            DiagnosticsTurnLatency.fromJson(_asMap(json['turnLatency'])),
        jobs: _asMapList(json['jobs'])
            .map(DiagnosticsJobStat.fromJson)
            .toList(growable: false),
        tools: _asMapList(json['tools'])
            .map(DiagnosticsToolStat.fromJson)
            .toList(growable: false),
        notifications: DiagnosticsNotificationStats.fromJson(
          _asMap(json['notifications']),
        ),
        upstream: _asMapList(json['upstream'])
            .map(DiagnosticsUpstreamStat.fromJson)
            .toList(growable: false),
        connections: DiagnosticsConnectionsStats.fromJson(
          _asMap(json['connections']),
        ),
      );
}

@immutable
class SystemLogEntryModel {
  const SystemLogEntryModel({
    required this.ts,
    this.pid = 0,
    required this.level,
    required this.module,
    required this.event,
    required this.msg,
    this.turnId,
    this.sessionId,
    this.jobId,
    this.durationMs,
    this.code,
    this.meta,
  });

  final int ts;
  final int pid;
  final String level;
  final String module;
  final String event;
  final String msg;
  final String? turnId;
  final String? sessionId;
  final String? jobId;
  final int? durationMs;
  final String? code;
  final Map<String, dynamic>? meta;

  factory SystemLogEntryModel.fromJson(Map<String, dynamic> json) {
    final rawMeta = json['meta'];
    return SystemLogEntryModel(
      ts: _asInt(json['ts']),
      pid: _asInt(json['pid']),
      level: json['level'] as String? ?? 'info',
      module: json['module'] as String? ?? 'boot',
      event: json['event'] as String? ?? '',
      msg: json['msg'] as String? ?? '',
      turnId: json['turnId'] as String?,
      sessionId: json['sessionId'] as String?,
      jobId: json['jobId'] as String?,
      durationMs: _asOptInt(json['durationMs']),
      code: json['code'] as String?,
      meta: rawMeta is Map<String, dynamic>
          ? rawMeta
          : (rawMeta is Map ? Map<String, dynamic>.from(rawMeta) : null),
    );
  }
}

@immutable
class DiagnosticsLogsPage {
  const DiagnosticsLogsPage({
    this.entries = const <SystemLogEntryModel>[],
    this.hasMore = false,
    this.nextBeforeTs,
    this.nextCursor,
  });

  final List<SystemLogEntryModel> entries;
  final bool hasMore;
  final int? nextBeforeTs;
  final String? nextCursor;

  factory DiagnosticsLogsPage.fromJson(Map<String, dynamic> json) =>
      DiagnosticsLogsPage(
        entries: _asMapList(json['entries'])
            .map(SystemLogEntryModel.fromJson)
            .toList(growable: false),
        hasMore: json['hasMore'] == true,
        nextBeforeTs: _asOptInt(json['nextBeforeTs']),
        nextCursor: json['nextCursor'] as String?,
      );
}

@immutable
class DiagnosticsExportResult {
  const DiagnosticsExportResult({
    required this.filename,
    required this.content,
  });

  final String filename;
  final String content;
}

@immutable
class DiagnosticsClearResult {
  const DiagnosticsClearResult({
    required this.ok,
    required this.scope,
    this.clearedStats = false,
    this.removedLogFiles = 0,
  });

  final bool ok;
  final String scope;
  final bool clearedStats;
  final int removedLogFiles;

  factory DiagnosticsClearResult.fromJson(Map<String, dynamic> json) =>
      DiagnosticsClearResult(
        ok: json['ok'] == true,
        scope: json['scope'] as String? ?? '',
        clearedStats: json['clearedStats'] == true,
        removedLogFiles: _asInt(json['removedLogFiles']),
      );
}
