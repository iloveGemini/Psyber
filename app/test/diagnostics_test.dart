import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/diagnostics/client_diagnostics_buffer.dart';
import 'package:psyber_app/core/diagnostics/client_diagnostics_store.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/settings/settings_panel.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _RacingLogsFakeApiClient extends FakePsyberApiClient {
  final List<Completer<DiagnosticsLogsPage>> pendingLogs =
      <Completer<DiagnosticsLogsPage>>[];

  @override
  Future<DiagnosticsLogsPage> fetchDiagnosticsLogs(
    ConnectionProfile profile, {
    String level = 'warn_error',
    String? module,
    String? turnId,
    String? q,
    int? beforeTs,
    String? beforeCursor,
    int limit = 80,
  }) {
    final c = Completer<DiagnosticsLogsPage>();
    pendingLogs.add(c);
    return c.future;
  }
}

class _FakeDiagnosticsStore implements ClientDiagnosticsStore {
  List<Map<String, dynamic>> stored = <Map<String, dynamic>>[];
  int saveCalls = 0;
  int clearCalls = 0;

  @override
  Future<List<Map<String, dynamic>>> loadErrors() async =>
      List<Map<String, dynamic>>.from(stored);

  @override
  Future<void> saveErrors(List<Map<String, dynamic>> entries) async {
    saveCalls += 1;
    stored = List<Map<String, dynamic>>.from(entries);
  }

  @override
  Future<void> clear() async {
    clearCalls += 1;
    stored.clear();
  }
}

DiagnosticsSummary _sampleSummary() => const DiagnosticsSummary(
      generatedAt: 1798862400000,
      rangeDays: 7,
      overallStatus: 'error',
      checks: <DiagnosticsHealthCheck>[
        DiagnosticsHealthCheck(
          id: 'vector_index',
          label: '向量索引覆盖',
          status: 'ok',
          summary: '覆盖率 98.5%',
          hint: '',
        ),
        DiagnosticsHealthCheck(
          id: 'llm_and_cache',
          label: '模型与缓存',
          status: 'warn',
          summary: '近 24h 主备降级 3 次',
          hint: '检查对应服务商密钥与限流状态',
        ),
        DiagnosticsHealthCheck(
          id: 'memory_cursors',
          label: '记忆整理游标',
          status: 'error',
          summary: '已滞后 75 小时',
          hint: '检查模型额度或查看 tidy 错误日志',
        ),
      ],
      process: DiagnosticsProcessStats(
        uptimeSec: 90060,
        pid: 4321,
        rssBytes: 240 * 1024 * 1024,
        heapUsedBytes: 96 * 1024 * 1024,
        eventLoopLagP95Ms: 18,
        uncaughtExceptions: 0,
        unhandledRejections: 0,
        droppedLogCount: 1,
        telemetryWriteErrors: 0,
      ),
      storage: DiagnosticsStorageStats(
        sqliteBytes: 12 * 1024 * 1024,
        walBytes: 2 * 1024 * 1024,
        eventsCount: 420,
        mediaBytes: 50 * 1024 * 1024,
        mediaAssetCount: 38,
        logsBytes: 512 * 1024,
        lastLocalBackupAt: 1798800000000,
        lastLocalBackupStatus: 'ok',
        lastCloudBackupStatus: 'none',
        consecutiveBackupFailures: 0,
      ),
      memory: DiagnosticsMemoryStats(
        activeCardsCount: 120,
        eligibleCardsCount: 118,
        vectorCoveredCount: 118,
        vectorCoverageRate: 1.0,
        frontmatterErrorCount: 0,
        disputedCardsCount: 1,
        embeddingConfigured: true,
        dailyWrapupLag: DiagnosticsCursorLag(lagItems: 3, lagHours: 2.5),
        bedtimeLag: DiagnosticsCursorLag(lagItems: 0, lagHours: 0),
        reflectDailyLag: DiagnosticsCursorLag(lagItems: 1, lagHours: 1.0),
        reflectWeeklyLag: DiagnosticsCursorLag(lagItems: 0, lagHours: 0),
        downgrades24h: DiagnosticsMemoryDowngrades(
          embeddingDegraded: 1,
          decisionErrors: 0,
          radarSkips: 2,
          unexpectedCacheMisses: 1,
        ),
      ),
      llm: DiagnosticsLlmStats(
        totalCalls: 84,
        errorCount: 2,
        errorRate: 0.0238,
        fallbackCount: 3,
        unexpectedCacheMisses: 1,
        avgTtftMs: 420,
        p95TtftMs: 980,
        byPurpose: <DiagnosticsLlmPurposeStat>[
          DiagnosticsLlmPurposeStat(
            purpose: 'chat',
            calls: 40,
            errors: 1,
            fallbacks: 2,
            avgDurationMs: 1450,
            inputTokens: 20000,
            outputTokens: 6000,
            cacheReadTokens: 12000,
            estimatedCostUsd: 0.1234,
          ),
          DiagnosticsLlmPurposeStat(
            purpose: 'tidy',
            calls: 12,
            errors: 0,
            fallbacks: 0,
            avgDurationMs: 2100,
            inputTokens: 8000,
            outputTokens: 2000,
            cacheReadTokens: 0,
            estimatedCostUsd: 0.0456,
          ),
        ],
        byProviderModel: <DiagnosticsLlmModelStat>[
          DiagnosticsLlmModelStat(
            provider: 'openai',
            model: 'gpt-5',
            calls: 84,
            errors: 2,
            errorRate: 0.0238,
            avgDurationMs: 1600,
            avgTtftMs: 420,
            estimatedCostUsd: 0.169,
          ),
        ],
      ),
      turnLatency: DiagnosticsTurnLatency(
        turnCount: 24,
        silentCount: 2,
        total: DiagnosticsLatencyPair(avgMs: 2200, p95Ms: 4100),
        lockWaitMs: DiagnosticsLatencyPair(avgMs: 40, p95Ms: 180),
        recallMs: DiagnosticsLatencyPair(avgMs: 120, p95Ms: 260),
        assembleMs: DiagnosticsLatencyPair(avgMs: 30, p95Ms: 65),
        mediaPrepMs: DiagnosticsLatencyPair(avgMs: 15, p95Ms: 80),
        ttftMs: DiagnosticsLatencyPair(avgMs: 420, p95Ms: 980),
        llmTotalMs: DiagnosticsLatencyPair(avgMs: 1800, p95Ms: 3400),
        toolsTotalMs: DiagnosticsLatencyPair(avgMs: 140, p95Ms: 600),
        persistMs: DiagnosticsLatencyPair(avgMs: 22, p95Ms: 55),
      ),
      jobs: <DiagnosticsJobStat>[
        DiagnosticsJobStat(
          name: 'tidy',
          total: 5,
          ok: 4,
          failed: 1,
          skipped: 0,
          degraded: 0,
          lastStatus: 'ok',
          lastDurationMs: 3200,
          consecutiveFailures: 0,
        ),
      ],
      tools: <DiagnosticsToolStat>[
        DiagnosticsToolStat(
          name: 'web_search',
          total: 10,
          failed: 3,
          blocked: 1,
          avgDurationMs: 650,
          p95DurationMs: 1200,
          failRate: 0.3,
        ),
      ],
      notifications: DiagnosticsNotificationStats(
        total: 6,
        sentCount: 4,
        failedCount: 1,
        suppressedCount: 1,
        failedChannels: <DiagnosticsNamedCount>[
          DiagnosticsNamedCount(label: 'bark', count: 1),
        ],
        suppressedReasons: <DiagnosticsNamedCount>[
          DiagnosticsNamedCount(label: 'foreground_active', count: 1),
        ],
      ),
      upstream: <DiagnosticsUpstreamStat>[
        DiagnosticsUpstreamStat(
          name: 'netease',
          total: 15,
          rateLimited: 1,
          errors: 2,
          recoveries: 1,
          lastStatus: 'ok',
        ),
      ],
      connections: DiagnosticsConnectionsStats(
        sseOnlineTotal: 2,
        sseForeground: 1,
        sseBackground: 1,
        syncResetCount: 1,
        mcpServers: <DiagnosticsMcpServerStat>[
          DiagnosticsMcpServerStat(
            id: 'chrome',
            enabled: true,
            status: 'connected',
            restartCount: 0,
          ),
        ],
        cowatchActive: true,
        cowatchRecoveries: 1,
      ),
    );

void main() {
  const profile = ConnectionProfile(
    baseUrl: 'http://127.0.0.1:8787',
    token: 'tok_test',
    deviceId: 'dev_1',
    instanceId: 'inst_1',
    deviceName: 'Test Mac',
  );

  group('Web-safe diagnostics source guardrail', () {
    test('buffer, store interface, stub, and web files avoid dart:io and dart:html', () {
      const files = <String>[
        'lib/core/diagnostics/client_diagnostics_buffer.dart',
        'lib/core/diagnostics/client_diagnostics_store.dart',
        'lib/core/diagnostics/client_diagnostics_store_stub.dart',
        'lib/core/diagnostics/client_diagnostics_store_web.dart',
        'lib/core/diagnostics/diagnostics_exporter.dart',
        'lib/core/diagnostics/diagnostics_exporter_stub.dart',
        'lib/core/diagnostics/diagnostics_exporter_web.dart',
      ];
      for (final rel in files) {
        final content = File(rel).readAsStringSync();
        expect(content.contains("import 'dart:io'"), isFalse, reason: rel);
        expect(content.contains("import 'dart:html'"), isFalse, reason: rel);
      }
    });
  });

  group('ClientDiagnosticsBuffer', () {
    test('enforces 300-entry ring cap, redacts secrets, collapses private paths, and truncates stack', () async {
      final store = _FakeDiagnosticsStore();
      var nowMs = 1700000000000;
      final buffer = ClientDiagnosticsBuffer(
        store: store,
        clock: () => nowMs++,
        persistThrottle: const Duration(milliseconds: 5),
      );

      for (var i = 0; i < 310; i++) {
        buffer.record(
          level: 'info',
          category: 'network',
          event: 'req_$i',
          msg: 'ok $i',
        );
      }
      expect(buffer.length, 300);
      expect(buffer.entries.first.event, 'req_309');
      expect(buffer.entries.last.event, 'req_10');

      final longStack = 'frame\n' * 300;
      buffer.record(
        level: 'error',
        category: 'app',
        event: 'secret.test',
        msg:
            'GET https://example.com/api/v1/media/abcdef0123456789?token=secret123#frag '
            'Bearer abcdef123456 sk-1234567890abcdef AIzaSyABCDEFGHIJKLMNOPQRST '
            'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF123456 '
            '/tmp/data/private/secret-diary.md user_drawer/hidden.md '
            '/tmp/data/private/my secret diary.md failed user_drawer/2026 diary note.md',
        stack: longStack,
        meta: const <String, dynamic>{
          'apiKey': 'should-be-dropped',
          'path': '/home/u/private/note.md',
        },
      );
      await buffer.flush();

      final latest = buffer.entries.first;
      expect(latest.msg.contains('secret123'), isFalse);
      expect(latest.msg.contains('?token='), isFalse);
      expect(latest.msg.contains('sk-1234567890abcdef'), isFalse);
      expect(latest.msg.contains('AIzaSyABCDEFGHIJKLMNOPQRST'), isFalse);
      expect(latest.msg.contains('eyJhbGciOiJIUzI1NiJ9'), isFalse);
      expect(latest.msg.contains('secret-diary.md'), isFalse);
      expect(latest.msg.contains('hidden.md'), isFalse);
      expect(latest.msg.contains('secret diary'), isFalse);
      expect(latest.msg.contains('diary note'), isFalse);
      expect(latest.msg.contains('[private]'), isTrue);
      expect(latest.msg.contains('[user_drawer]'), isTrue);
      expect(latest.meta?['apiKey'], isNull);
      expect(latest.meta?['path'], '[private]');
      expect((latest.meta?['stack'] as String).length, lessThanOrEqualTo(800));
      expect(store.saveCalls, 1);
      expect(store.stored.length, 1);

      final exported = buffer.exportSanitizedJson(maxEntries: 200);
      expect(exported.length, 200);
      expect(exported.last['event'], 'secret.test');

      final restored = ClientDiagnosticsBuffer(store: store);
      await restored.init();
      expect(restored.length, 1);
      expect(restored.entries.first.event, 'secret.test');

      await buffer.clear();
      expect(buffer.length, 0);
      expect(store.clearCalls, 1);
      expect(store.stored, isEmpty);
      buffer.dispose();
      restored.dispose();
    });
  });

  group('DiagnosticsSection widget', () {
    testWidgets('pins non-green checks first, switches all 4 tabs & log sources, clears stats, and fits < 640px', (tester) async {
      final api = FakePsyberApiClient()
        ..diagnosticsSummary = _sampleSummary()
        ..diagnosticsLogsPage = const DiagnosticsLogsPage(
          entries: <SystemLogEntryModel>[
            SystemLogEntryModel(
              ts: 1798862390000,
              level: 'warn',
              module: 'recall',
              event: 'recall.embedding_degraded',
              msg: '向量不可用，已降级 FTS5',
              code: 'EMBEDDING_UNAVAILABLE',
              durationMs: 320,
            ),
          ],
          hasMore: true,
          nextBeforeTs: 1798862390000,
          nextCursor: '1798862390000:system.jsonl:12',
        );
      final buffer = ClientDiagnosticsBuffer()
        ..record(
          level: 'warn',
          category: 'network',
          event: 'http.timeout',
          msg: 'GET /api/v1/door 失败（TIMEOUT）',
          durationMs: 2500,
        );
      final controller = AppController(
        api: api,
        storage: MemorySessionStorage(profile),
        diagnosticsBuffer: buffer,
      );
      controller.profileNotifier.value = profile;

      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.fromPalette(PsyberPalette.warmPaper),
          home: Scaffold(
            body: SettingsPanelContent(
              key: const ValueKey('diag_wide_alignment'),
              controller: controller,
              initialSection: SettingsSection.diagnostics,
              onClose: () {},
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(tester.takeException(), isNull);
      expect(find.byKey(const Key('diagnostics_section')), findsOneWidget);
      expect(find.byKey(const Key('diag_overview_panel')), findsOneWidget);

      // 非绿置顶：error(记忆整理游标) < warn(模型与缓存) < ok(向量索引覆盖)
      final errorY =
          tester.getTopLeft(find.byKey(const Key('diag_check_memory_cursors'))).dy;
      final warnY =
          tester.getTopLeft(find.byKey(const Key('diag_check_llm_and_cache'))).dy;
      final okY =
          tester.getTopLeft(find.byKey(const Key('diag_check_vector_index'))).dy;
      expect(errorY, lessThan(warnY));
      expect(warnY, lessThan(okY));

      // 切换「模型与耗时」
      await tester.tap(find.byKey(const Key('diag_tab_llm')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('diag_llm_panel')), findsOneWidget);
      expect(find.text('主对话'), findsOneWidget);
      expect(tester.takeException(), isNull);

      // 切换「任务、记忆与工具」
      await tester.tap(find.byKey(const Key('diag_tab_jobs')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('diag_jobs_panel')), findsOneWidget);
      expect(find.text('118/118 (100.0%)'), findsOneWidget);
      expect(find.text('web_search'), findsOneWidget);
      expect(tester.takeException(), isNull);

      // 切换「日志」-> 验证加载更多携带 beforeCursor -> 再切到「本端 App」
      await tester.tap(find.byKey(const Key('diag_tab_logs')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('diag_logs_panel')), findsOneWidget);
      expect(find.text('recall.embedding_degraded'), findsOneWidget);
      expect(tester.takeException(), isNull);

      api.diagnosticsLogsPage = const DiagnosticsLogsPage(
        entries: <SystemLogEntryModel>[
          SystemLogEntryModel(
            ts: 1798862390000,
            level: 'error',
            module: 'tidy',
            event: 'tidy.failed',
            msg: '同毫秒下一页日志',
          ),
        ],
        hasMore: false,
      );
      final loadMoreBtn = find.byKey(const Key('diag_logs_load_more'));
      await tester.ensureVisible(loadMoreBtn);
      await tester.tap(loadMoreBtn);
      await tester.pumpAndSettle();
      expect(
        api.diagnosticsLogCalls.last.beforeCursor,
        '1798862390000:system.jsonl:12',
      );
      expect(find.text('tidy.failed'), findsOneWidget);

      await tester.tap(find.byKey(const Key('diag_log_source_client')));
      await tester.pumpAndSettle();
      expect(find.text('http.timeout'), findsOneWidget);
      expect(tester.takeException(), isNull);

      // 二次确认清空统计
      final clearBtn = find.byKey(const Key('diag_clear_btn'));
      await tester.ensureVisible(clearBtn);
      await tester.tap(clearBtn);
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('diag_clear_dialog')), findsOneWidget);
      await tester.tap(find.byKey(const Key('diag_clear_scope_stats')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('diag_clear_confirm_btn')));
      await tester.pumpAndSettle();
      expect(api.clearedDiagnosticsScopes, <String>['stats']);

      controller.dispose();
      buffer.dispose();
    });
  });

  group('DiagnosticsSection async race guard', () {
    testWidgets('stale log filter response does not overwrite newer selection', (tester) async {
      final api = _RacingLogsFakeApiClient()..diagnosticsSummary = _sampleSummary();
      final controller = AppController(
        api: api,
        storage: MemorySessionStorage(profile),
      );
      controller.profileNotifier.value = profile;

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.fromPalette(PsyberPalette.warmPaper),
          home: Scaffold(
            body: SettingsPanelContent(
              key: const ValueKey('diag_wide_alignment'),
              controller: controller,
              initialSection: SettingsSection.diagnostics,
              onClose: () {},
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('diag_tab_logs')));
      await tester.pump();
      await tester.tap(find.byKey(const Key('diag_log_level_error')));
      await tester.pump();

      // 第二个请求（error）先完成
      api.pendingLogs[1].complete(
        const DiagnosticsLogsPage(
          entries: <SystemLogEntryModel>[
            SystemLogEntryModel(
              ts: 1798862390000,
              level: 'error',
              module: 'tidy',
              event: 'fresh.error',
              msg: '最新筛选结果',
            ),
          ],
          hasMore: false,
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('fresh.error'), findsOneWidget);

      // 第一个旧请求（warn_error）晚到，绝不得覆盖当前列表
      api.pendingLogs[0].complete(
        const DiagnosticsLogsPage(
          entries: <SystemLogEntryModel>[
            SystemLogEntryModel(
              ts: 1798862380000,
              level: 'warn',
              module: 'recall',
              event: 'stale.warn',
              msg: '过期响应',
            ),
          ],
          hasMore: false,
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('fresh.error'), findsOneWidget);
      expect(find.text('stale.warn'), findsNothing);

      controller.dispose();
    });
  });

  group('UsageSection scope switch', () {
    testWidgets('switches between 仅对话 and 含后台全部 with purpose breakdown and coverageSince note', (tester) async {
      final coverageMs =
          DateTime.now().subtract(const Duration(days: 2)).millisecondsSinceEpoch;
      final api = FakePsyberApiClient()
        ..usageStats = const UsageStatsSnapshot(
          scope: 'chat',
          unit: 'turns',
          today: UsageBucket(turnCount: 3, estimatedCostUsd: 0.03),
          total: UsageBucket(
            turnCount: 10,
            inputTokens: 5000,
            outputTokens: 1200,
            cacheReadTokens: 2000,
            cacheHitRate: 0.4,
            estimatedCostUsd: 0.10,
          ),
          byModel: <ModelUsageEntry>[
            ModelUsageEntry(
              model: 'gpt-5',
              bucket: UsageBucket(turnCount: 10, estimatedCostUsd: 0.10),
            ),
          ],
        )
        ..allScopeUsageStats = UsageStatsSnapshot(
          scope: 'all',
          unit: 'calls',
          coverageSince: coverageMs,
          today: const UsageBucket(turnCount: 8, callCount: 8, estimatedCostUsd: 0.08),
          total: const UsageBucket(
            turnCount: 25,
            callCount: 25,
            inputTokens: 12000,
            outputTokens: 3000,
            cacheReadTokens: 4000,
            cacheHitRate: 0.33,
            estimatedCostUsd: 0.25,
          ),
          byPurpose: const <UsagePurposeEntry>[
            UsagePurposeEntry(
              purpose: 'chat',
              bucket: UsageBucket(turnCount: 15, callCount: 15, estimatedCostUsd: 0.15),
            ),
            UsagePurposeEntry(
              purpose: 'tidy',
              bucket: UsageBucket(turnCount: 10, callCount: 10, estimatedCostUsd: 0.10),
            ),
          ],
        );
      final controller = AppController(
        api: api,
        storage: MemorySessionStorage(profile),
      );
      controller.profileNotifier.value = profile;

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.fromPalette(PsyberPalette.warmPaper),
          home: Scaffold(
            body: SettingsPanelContent(
              controller: controller,
              initialSection: SettingsSection.usage,
              onClose: () {},
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.text('10 轮对话'), findsOneWidget);
      expect(find.byKey(const Key('usage_by_purpose_card')), findsNothing);

      await tester.tap(find.byKey(const Key('usage_scope_all')));
      await tester.pumpAndSettle();

      expect(api.usageStatsCalls.last.scope, 'all');
      expect(find.text('25 次调用'), findsOneWidget);
      expect(find.byKey(const Key('usage_by_purpose_card')), findsOneWidget);
      expect(find.text('主对话'), findsOneWidget);
      expect(find.text('记忆整理'), findsOneWidget);
      expect(find.byKey(const Key('usage_coverage_since_note')), findsOneWidget);
      expect(find.textContaining('起按实际模型调用统计'), findsOneWidget);

      // days=1 按本地自然日零点比较（今日 00:00 + 1s 应显示；今日 00:00 本身不显示）
      final now = DateTime.now();
      final todayMidnightMs = DateTime(now.year, now.month, now.day).millisecondsSinceEpoch;
      api.allScopeUsageStats = UsageStatsSnapshot(
        scope: 'all',
        unit: 'calls',
        coverageSince: todayMidnightMs + 1000,
        today: const UsageBucket(turnCount: 2, callCount: 2, estimatedCostUsd: 0.02),
        total: const UsageBucket(turnCount: 2, callCount: 2, estimatedCostUsd: 0.02),
      );
      await tester.tap(find.byKey(const Key('usage_range_1')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('usage_coverage_since_note')), findsOneWidget);

      api.allScopeUsageStats = UsageStatsSnapshot(
        scope: 'all',
        unit: 'calls',
        coverageSince: todayMidnightMs,
        today: const UsageBucket(turnCount: 2, callCount: 2, estimatedCostUsd: 0.02),
        total: const UsageBucket(turnCount: 2, callCount: 2, estimatedCostUsd: 0.02),
      );
      await tester.tap(find.byKey(const Key('usage_range_7')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('usage_range_1')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('usage_coverage_since_note')), findsNothing);

      controller.dispose();
    });
  });

  group('DiagnosticsMemoryStats backward compatibility', () {
    test('defaults eligibleCardsCount to activeCardsCount when omitted', () {
      final parsed = DiagnosticsMemoryStats.fromJson(const <String, dynamic>{
        'activeCardsCount': 42,
        'vectorCoveredCount': 40,
        'vectorCoverageRate': 0.952,
      });
      expect(parsed.activeCardsCount, 42);
      expect(parsed.eligibleCardsCount, 42);

      final withEligible = DiagnosticsMemoryStats.fromJson(const <String, dynamic>{
        'activeCardsCount': 100,
        'eligibleCardsCount': 80,
        'vectorCoveredCount': 80,
        'vectorCoverageRate': 1.0,
      });
      expect(withEligible.eligibleCardsCount, 80);
    });
  });

  group('Wide layout edge alignment regression', () {
    testWidgets('usage and diagnostics list items span full card width instead of centering', (tester) async {
      tester.view.physicalSize = const Size(1100, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient()
        ..allScopeUsageStats = const UsageStatsSnapshot(
          scope: 'all',
          unit: 'calls',
          today: UsageBucket(turnCount: 14, callCount: 14, estimatedCostUsd: 0.69),
          total: UsageBucket(turnCount: 14, callCount: 14, estimatedCostUsd: 0.69),
          byPurpose: <UsagePurposeEntry>[
            UsagePurposeEntry(
              purpose: 'wake',
              bucket: UsageBucket(turnCount: 14, callCount: 14, estimatedCostUsd: 0.69),
            ),
          ],
          daily: <DailyUsageEntry>[
            DailyUsageEntry(
              date: '2027-01-02',
              bucket: UsageBucket(turnCount: 14, callCount: 14, cacheHitRate: 0.654, estimatedCostUsd: 0.69),
            ),
          ],
        )
        ..diagnosticsSummary = _sampleSummary()
        ..diagnosticsLogsPage = const DiagnosticsLogsPage(
          entries: <SystemLogEntryModel>[
            SystemLogEntryModel(
              ts: 1798862390000,
              level: 'warn',
              module: 'engine',
              event: 'engine.slow_turn',
              msg: '单轮对话耗时超过阈值',
            ),
          ],
        );

      final controller = AppController(
        api: api,
        storage: MemorySessionStorage(profile),
      );
      controller.profileNotifier.value = profile;

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.fromPalette(PsyberPalette.warmPaper),
          home: Scaffold(
            body: SettingsPanelContent(
              controller: controller,
              initialSection: SettingsSection.usage,
              onClose: () {},
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('usage_scope_all')));
      await tester.pumpAndSettle();

      final purposeCard = tester.getRect(find.byKey(const Key('usage_by_purpose_card')));
      expect(tester.getTopLeft(find.text('主动唤醒')).dx - purposeCard.left, lessThan(40));
      expect(purposeCard.right - tester.getTopRight(find.text('14 次 · \$0.6900')).dx, lessThan(40));
      expect(tester.getTopLeft(find.text('2027-01-02')).dx - purposeCard.left, lessThan(40));
      expect(purposeCard.right - tester.getTopRight(find.text('14 次 · 命中 65.4% · \$0.6900')).dx, lessThan(40));

      // 切到运行诊断 -> 模型与耗时 & 日志
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.fromPalette(PsyberPalette.warmPaper),
          home: Scaffold(
            body: SettingsPanelContent(
              key: const ValueKey('diag_wide_alignment'),
              controller: controller,
              initialSection: SettingsSection.diagnostics,
              onClose: () {},
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('diag_tab_llm')));
      await tester.pumpAndSettle();
      final llmPanel = tester.getRect(find.byKey(const Key('diag_llm_panel')));
      expect(tester.getTopLeft(find.text('主对话')).dx - llmPanel.left, lessThan(40));
      expect(tester.getTopLeft(find.text('openai / gpt-5')).dx - llmPanel.left, lessThan(40));

      await tester.tap(find.byKey(const Key('diag_tab_logs')));
      await tester.pumpAndSettle();
      final logsPanel = tester.getRect(find.byKey(const Key('diag_logs_panel')));
      expect(tester.getTopLeft(find.text('单轮对话耗时超过阈值')).dx - logsPanel.left, lessThan(40));

      // 桌面设置弹层（760x620，右侧面板约 560px < 640px）下顶部栏与筛选栏保持单行横排
      tester.view.physicalSize = const Size(760, 620);
      await tester.pumpAndSettle();
      final statusCenterY = tester.getCenter(find.text('严重')).dy;
      final exportCenterY = tester.getCenter(find.byKey(const Key('diag_export_btn'))).dy;
      expect((statusCenterY - exportCenterY).abs(), lessThan(4));
      final ddCenterY = tester.getCenter(find.byKey(const Key('diag_log_module_dropdown'))).dy;
      final searchCenterY = tester.getCenter(find.byKey(const Key('diag_log_search_input'))).dy;
      final btnCenterY = tester.getCenter(find.byKey(const Key('diag_log_search_btn'))).dy;
      expect((ddCenterY - searchCenterY).abs(), lessThan(4));
      expect((btnCenterY - searchCenterY).abs(), lessThan(4));
      expect(tester.takeException(), isNull);

      controller.dispose();
    });
  });
}
