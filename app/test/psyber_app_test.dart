import 'dart:async';
import 'dart:io';

import 'package:flutter/cupertino.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/media/image_picker.dart';
import 'package:psyber_app/core/media/voice_bridge.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/music/music_controller.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/network/lan_discovery.dart';
import 'package:psyber_app/core/perception/perception_reporter.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/core/translation/translation_bridge.dart';
import 'package:psyber_app/expression/expression_renderer.dart';
import 'package:psyber_app/features/activities/activity_banner_slot.dart';
import 'package:psyber_app/features/hub/book_reader_page.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/shelf_detail_page.dart';
import 'package:psyber_app/features/hub/shelf_page.dart';
import 'package:psyber_app/features/space/desk_page.dart';
import 'package:psyber_app/features/space/drawer_page.dart';
import 'package:psyber_app/features/space/space_hub_page.dart';
import 'package:psyber_app/features/space/space_models.dart';
import 'package:psyber_app/features/space/space_widgets.dart';
import 'package:psyber_app/features/chat/widgets/cinema_snapshot_card.dart';
import 'package:psyber_app/features/chat/widgets/door_threshold_bar.dart';
import 'package:psyber_app/features/chat/widgets/timeline_items.dart';
import 'package:psyber_app/features/settings/settings_panel.dart';
import 'package:psyber_app/main.dart';
import 'package:psyber_app/shared/qr_code_view.dart';
import 'package:psyber_app/shared/theme.dart';

class FakePsyberApiClient implements PsyberApiClient {
  GenesisStatus genesis = GenesisStatus.completedDefault;
  DoorStatus door = DoorStatus.initial;
  List<TimelineItem> history = <TimelineItem>[];
  List<StickerView> stickers = <StickerView>[];
  SettingsSnapshot settings = const SettingsSnapshot(
    timezone: 'Asia/Shanghai',
    providers: {
      'openai': ProviderSettingsView(
        id: 'openai',
        kind: 'openai',
        authMode: 'api_key',
        authStatus: 'configured',
      ),
    },
    chatSlot: ModelSlotView(provider: 'openai', model: 'gpt-4o'),
    circadian: CircadianSettings(
      sleepStart: '23:30',
      sleepEnd: '07:30',
      proactiveEnabled: true,
    ),
    desktopNotifyEnabled: true,
    devices: [
      PairedDeviceView(
        deviceId: 'dev-1',
        deviceName: 'Mac',
        platform: 'macos',
        createdAt: 1795046400000,
        lastSeenAt: 1795046400000,
      ),
    ],
  );
  ActivitySessionView? activeActivity;
  CinemaBridgeInfo cinemaBridgeInfo = const CinemaBridgeInfo(
    bridgeUrl: 'http://127.0.0.1:18765',
    configured: true,
    reachable: true,
    autoStart: true,
    canAutoStart: true,
    activeDrama: '测试剧集',
    progress: '12:03 / 45:00',
    contentMode: 'drama',
  );
  CinemaBridgeInfo? cinemaStartBridgeOverride;
  int cinemaBridgeProbeCount = 0;

  final List<Map<String, Object?>> sentPayloads = <Map<String, Object?>>[];
  final List<Map<String, dynamic>> settingsPatches = <Map<String, dynamic>>[];
  final List<String> endedCinemaIds = <String>[];
  final List<Map<String, Object?>> switchedVersions = <Map<String, Object?>>[];
  int mediaUploadCount = 0;
  final Map<String, List<RecallTraceItem>> recallByTurn =
      <String, List<RecallTraceItem>>{};
  final Map<String, TurnRecallLogView> recallLogByTurn =
      <String, TurnRecallLogView>{};
  final List<Map<String, Object?>> feedbackSubmitted = <Map<String, Object?>>[];
  final List<String> abortedTurnIds = <String>[];
  int recallFetchCount = 0;
  int streamOpenCount = 0;
  int historyFetchCount = 0;
  int revokeCount = 0;
  String? lastRevokedDeviceId;
  final List<String> retriedTurnIds = <String>[];
  int wrapUpCallCount = 0;
  UserStatus userStatus = UserStatus.initial;
  MusicOverviewView musicOverview = const MusicOverviewView();
  List<MusicTrackView> musicSearchResults = const <MusicTrackView>[];
  List<MusicSearchPlaylistView> musicSearchPlaylistsResults =
      const <MusicSearchPlaylistView>[];
  List<MusicSearchAlbumView> musicSearchAlbumsResults =
      const <MusicSearchAlbumView>[];
  Map<String, MusicAlbumDetailView> musicAlbumDetails =
      const <String, MusicAlbumDetailView>{};
  List<MusicRecentSongItemView> musicRecentSongs =
      const <MusicRecentSongItemView>[];
  Map<String, MusicCommentsPageView> musicCommentsPages =
      const <String, MusicCommentsPageView>{};
  Map<String, MusicCommentFloorPageView> musicCommentFloors =
      const <String, MusicCommentFloorPageView>{};
  final Set<String> musicLikedComments = <String>{};
  List<MusicPlaylistSummaryView> musicPlaylists = const <MusicPlaylistSummaryView>[];
  Map<String, List<MusicTrackView>> musicPlaylistTracks = <String, List<MusicTrackView>>{};
  List<MusicTrackView> musicRecommendTracks = const <MusicTrackView>[];
  List<MusicTrackView> musicFmTracks = const <MusicTrackView>[];
  Future<List<MusicTrackView>> Function()? musicFmHandler;
  final List<String> musicFmTrashedIds = <String>[];
  List<String> musicLikeIds = <String>[];
  final List<Map<String, dynamic>> musicStatePatches = <Map<String, dynamic>>[];
  final List<Map<String, String>> musicIntelligenceCalls = <Map<String, String>>[];
  Future<MusicTrackView> Function(String trackId)? musicParseOverride;
  String? musicSearchError;
  int musicPlaylistsFetchCount = 0;
  int musicRecommendFetchCount = 0;
  int musicQrPollCount = 0;
  NeteaseAuthStatusView? musicQrLoginResult;
  final List<String> retractedIds = <String>[];
  final List<String> retriedDigestIds = <String>[];
  final List<String> openedShareIds = <String>[];
  final List<String> openedDoorNoteIds = <String>[];
  UsageStatsSnapshot usageStats = const UsageStatsSnapshot(
    today: UsageBucket(
      turnCount: 3,
      inputTokens: 4000,
      outputTokens: 600,
      cacheReadTokens: 3000,
      cacheHitRate: 0.4286,
      estimatedCostUsd: 0.0125,
    ),
    total: UsageBucket(
      turnCount: 12,
      inputTokens: 20000,
      outputTokens: 3000,
      cacheReadTokens: 15000,
      cacheHitRate: 0.4286,
      estimatedCostUsd: 0.054,
    ),
    byModel: [
      ModelUsageEntry(
        model: 'gpt-4o',
        bucket: UsageBucket(turnCount: 12, estimatedCostUsd: 0.054),
      ),
    ],
  );
  final List<String> uploadedAvatars = <String>[];
  int llmTestCount = 0;
  int notificationTestCount = 0;
  bool failNextSend = false;
  final List<String> reconnectedMcpIds = <String>[];
  final List<Map<String, Object?>> resolvedApprovals = <Map<String, Object?>>[];
  final List<Map<String, Object?>> resolvedAskUsers = <Map<String, Object?>>[];
  PerceptionLedgerView perceptionLedger = const PerceptionLedgerView();
  final List<String> clearedPerceptionScopes = <String>[];
  int recomputeHabitCalls = 0;
  Future<HabitProfileSummaryView?> Function()? onRecomputeHabit;
  final List<Map<String, dynamic>> reportedPerceptions = <Map<String, dynamic>>[];
  List<McpPresetView> mcpPresets = const [
    McpPresetView(
      id: 'fetch',
      label: '网页抓取 (Fetch)',
      description: '按需抓取公开网页正文',
      transport: 'stdio',
      command: 'uvx',
      args: ['mcp-server-fetch'],
      trustLevel: 'confirm',
    ),
  ];

  StreamController<SseEventFrame>? _streamController;

  void emitSse(String event, Map<String, dynamic> data, {String? id}) {
    _streamController?.add(SseEventFrame(event: event, data: data, id: id));
  }

  Future<void> closeStream() async {
    await _streamController?.close();
    _streamController = null;
  }

  Future<HealthInfo> Function(String baseUrl)? checkHealthHandler;

  @override
  Future<HealthInfo> checkHealth(String baseUrl) async {
    if (checkHealthHandler != null) {
      return checkHealthHandler!(baseUrl);
    }
    return const HealthInfo(
      ok: true,
      version: '0.1.0',
      instanceId: 'inst-test-001',
      serverTimeMs: 1795046400000,
    );
  }

  @override
  Future<ConnectionProfile> pair({
    required String baseUrl,
    required String code,
    required String deviceName,
    required String platform,
    String? clientId,
  }) async {
    if (code.trim() != 'ABCD-1234') {
      throw const ApiException(
        statusCode: 401,
        code: 'PAIR_CODE_INVALID',
        message: '配对码错误',
      );
    }
    return ConnectionProfile(
      baseUrl: baseUrl,
      token: 'demo-session-value',
      deviceId: 'dev-test',
      instanceId: 'inst-test-001',
      deviceName: deviceName,
    );
  }

  @override
  Future<ConnectionProfile> localPair({
    required String baseUrl,
    required String secret,
    required String deviceName,
    required String platform,
    String? clientId,
  }) async {
    if (secret.trim() != 'local-secret-demo') {
      throw const ApiException(
        statusCode: 401,
        code: 'LOCAL_SECRET_INVALID',
        message: '本机配对密钥无效',
      );
    }
    return ConnectionProfile(
      baseUrl: baseUrl,
      token: 'demo-local-session',
      deviceId: 'dev-local-mac',
      instanceId: 'inst-test-001',
      deviceName: deviceName,
    );
  }

  @override
  Future<IssuedPairCodeView> issuePairCode(ConnectionProfile profile) async {
    return IssuedPairCodeView(
      code: 'ABCD-1234',
      expiresAt: DateTime.now().millisecondsSinceEpoch + 300000,
      urls: const ['http://lan-peer.local:3721'],
      qrPayload: '{"v":1,"urls":["http://lan-peer.local:3721"],"code":"ABCD-1234"}',
    );
  }

  @override
  Future<GenesisStatus> getGenesis(ConnectionProfile profile) async => genesis;

  @override
  Future<void> submitGenesis(
    ConnectionProfile profile, {
    String? residentName,
    String? userName,
    String? userPronoun,
    required String timezone,
    String? sleepStart,
    String? sleepEnd,
    String? providerKind,
    String? baseUrl,
    String? modelName,
    String? apiKey,
  }) async {
    genesis = GenesisStatus(
      initialized: true,
      named: residentName != null && residentName.trim().isNotEmpty,
      residentName: residentName?.trim().isEmpty == true ? null : residentName?.trim(),
      userName: userName?.trim().isEmpty == true ? null : userName?.trim(),
      userPronoun: userPronoun?.trim().isEmpty == true ? null : userPronoun?.trim(),
      hasChatProvider: apiKey != null && apiKey.trim().isNotEmpty,
      timezone: timezone,
      sleepStart: sleepStart ?? '23:30',
      sleepEnd: sleepEnd ?? '07:30',
    );
  }

  @override
  Future<SettingsSnapshot> getSettings(ConnectionProfile profile) async => settings;

  @override
  Future<SettingsSnapshot> updateSettings(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    settingsPatches.add(patch);
    final rawCircadian = patch['circadian'];
    final rawPulse = patch['pulse'];
    if (rawCircadian is Map<String, dynamic> || rawPulse is Map<String, dynamic>) {
      final cMap = rawCircadian is Map<String, dynamic> ? rawCircadian : const <String, dynamic>{};
      final pMap = rawPulse is Map<String, dynamic> ? rawPulse : const <String, dynamic>{};
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        circadian: CircadianSettings(
          sleepStart: cMap['sleepStart'] as String? ?? settings.circadian.sleepStart,
          sleepEnd: cMap['sleepEnd'] as String? ?? settings.circadian.sleepEnd,
          proactiveEnabled:
              cMap['proactiveEnabled'] as bool? ?? settings.circadian.proactiveEnabled,
          dailyWakeBudget:
              (cMap['dailyWakeBudget'] as num?)?.toInt() ?? settings.circadian.dailyWakeBudget,
        ),
        pulse: PulseSettings(
          mode: pMap['mode'] as String? ?? settings.pulse.mode,
          intervalMin: (pMap['intervalMin'] as num?)?.toInt() ?? settings.pulse.intervalMin,
          minCooldownMin:
              (pMap['minCooldownMin'] as num?)?.toInt() ?? settings.pulse.minCooldownMin,
          threshold: (pMap['threshold'] as num?)?.toDouble() ?? settings.pulse.threshold,
          timeoutMs: (pMap['timeoutMs'] as num?)?.toInt() ?? settings.pulse.timeoutMs,
          logEnabled: pMap['logEnabled'] as bool? ?? settings.pulse.logEnabled,
        ),
        residentSchedule: settings.residentSchedule,
        perception: settings.perception,
        desktopNotifyEnabled: settings.desktopNotifyEnabled,
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
        devices: settings.devices,
        mcpServers: settings.mcpServers,
      );
    }
    final rawPerception = patch['perception'];
    if (rawPerception is Map<String, dynamic>) {
      final cur = settings.perception;
      final desk = rawPerception['desk'] is Map
          ? Map<String, dynamic>.from(rawPerception['desk'] as Map)
          : const <String, dynamic>{};
      final place = rawPerception['place'] is Map
          ? Map<String, dynamic>.from(rawPerception['place'] as Map)
          : const <String, dynamic>{};
      final phone = rawPerception['phone'] is Map
          ? Map<String, dynamic>.from(rawPerception['phone'] as Map)
          : const <String, dynamic>{};
      final weather = rawPerception['weather'] is Map
          ? Map<String, dynamic>.from(rawPerception['weather'] as Map)
          : const <String, dynamic>{};
      final music = rawPerception['music'] is Map
          ? Map<String, dynamic>.from(rawPerception['music'] as Map)
          : const <String, dynamic>{};
      final routine = rawPerception['routine'] is Map
          ? Map<String, dynamic>.from(rawPerception['routine'] as Map)
          : const <String, dynamic>{};
      final ambient = rawPerception['ambient'] is Map
          ? Map<String, dynamic>.from(rawPerception['ambient'] as Map)
          : const <String, dynamic>{};
      final presence = rawPerception['presence'] is Map
          ? Map<String, dynamic>.from(rawPerception['presence'] as Map)
          : const <String, dynamic>{};
      final calendarBusy = rawPerception['calendarBusy'] is Map
          ? Map<String, dynamic>.from(rawPerception['calendarBusy'] as Map)
          : const <String, dynamic>{};
      final habit = rawPerception['habit'] is Map
          ? Map<String, dynamic>.from(rawPerception['habit'] as Map)
          : const <String, dynamic>{};
      final nextPerception = PerceptionSettings(
        enabled: rawPerception['enabled'] as bool? ?? cur.enabled,
        deskEnabled: desk['enabled'] as bool? ?? cur.deskEnabled,
        deskLocalFallback: desk['localFallback'] as bool? ?? cur.deskLocalFallback,
        deskPollIntervalSec:
            (desk['pollIntervalSec'] as num?)?.toInt() ?? cur.deskPollIntervalSec,
        deskIdleThresholdMin:
            (desk['idleThresholdMin'] as num?)?.toInt() ?? cur.deskIdleThresholdMin,
        deskStreakGraceMin:
            (desk['streakGraceMin'] as num?)?.toInt() ?? cur.deskStreakGraceMin,
        placeEnabled: place['enabled'] as bool? ?? cur.placeEnabled,
        phoneEnabled: phone['enabled'] as bool? ?? cur.phoneEnabled,
        weatherEnabled: weather['enabled'] as bool? ?? cur.weatherEnabled,
        weatherCity: weather.containsKey('city')
            ? ((weather['city'] as String?) ?? '').trim()
            : cur.weatherCity,
        weatherLatitude:
            (weather['latitude'] as num?)?.toDouble() ?? cur.weatherLatitude,
        weatherLongitude:
            (weather['longitude'] as num?)?.toDouble() ?? cur.weatherLongitude,
        weatherPollIntervalMin:
            (weather['pollIntervalMin'] as num?)?.toInt() ?? cur.weatherPollIntervalMin,
        weatherTempSwingThresholdC:
            (weather['tempSwingThresholdC'] as num?)?.toInt() ??
                cur.weatherTempSwingThresholdC,
        musicEnabled: music['enabled'] as bool? ?? cur.musicEnabled,
        musicIncludeTrackInfo:
            music['includeTrackInfo'] as bool? ?? cur.musicIncludeTrackInfo,
        routineEnabled: routine['enabled'] as bool? ?? cur.routineEnabled,
        ambientEnabled: ambient['enabled'] as bool? ?? cur.ambientEnabled,
        ambientRegion: (ambient['region'] as String?) ?? cur.ambientRegion,
        ambientAutoSyncTimezone:
            ambient['autoSyncTimezone'] as bool? ?? cur.ambientAutoSyncTimezone,
        presenceEnabled: presence['enabled'] as bool? ?? cur.presenceEnabled,
        calendarBusyEnabled:
            calendarBusy['enabled'] as bool? ?? cur.calendarBusyEnabled,
        habitEnabled: habit['enabled'] as bool? ?? cur.habitEnabled,
        habitWorkdayWindowDays:
            (habit['workdayWindowDays'] as num?)?.toInt() ?? cur.habitWorkdayWindowDays,
        habitOffdayWindowDays:
            (habit['offdayWindowDays'] as num?)?.toInt() ?? cur.habitOffdayWindowDays,
        logEnabled: rawPerception['logEnabled'] as bool? ?? cur.logEnabled,
      );
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        thinkingLevel: settings.thinkingLevel,
        userAvatarUrl: settings.userAvatarUrl,
        residentAvatarUrl: settings.residentAvatarUrl,
        circadian: settings.circadian,
        residentSchedule: settings.residentSchedule,
        perception: nextPerception,
        desktopNotifyEnabled: settings.desktopNotifyEnabled,
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
        devices: settings.devices,
        mcpServers: settings.mcpServers,
      );
    }
    final rawMcp = patch['mcpServers'];
    if (rawMcp is List<dynamic>) {
      final nextMcp = rawMcp
          .whereType<Map<String, dynamic>>()
          .map(
            (m) => McpServerView(
              id: m['id'] as String? ?? '',
              enabled: m['enabled'] != false,
              transport: m['transport'] as String? ?? 'stdio',
              description: m['description'] as String?,
              command: m['command'] as String?,
              url: m['url'] as String?,
              trustLevel: m['trustLevel'] as String? ?? 'confirm',
              status: m['enabled'] == false ? 'disabled' : 'connected',
              toolCount: m['enabled'] == false ? 0 : 2,
            ),
          )
          .toList(growable: false);
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        thinkingLevel: settings.thinkingLevel,
        userAvatarUrl: settings.userAvatarUrl,
        residentAvatarUrl: settings.residentAvatarUrl,
        circadian: settings.circadian,
        residentSchedule: settings.residentSchedule,
        perception: settings.perception,
        desktopNotifyEnabled: settings.desktopNotifyEnabled,
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
        devices: settings.devices,
        bash: settings.bash,
        webSearch: settings.webSearch,
        mcpServers: nextMcp,
        tools: settings.tools,
        disabledTools: settings.disabledTools,
      );
    }
    final rawWebSearch = patch['webSearch'];
    final rawWebSearchSecrets = patch['webSearchSecrets'];
    if (rawWebSearch is Map<String, dynamic> || rawWebSearchSecrets is Map<String, dynamic>) {
      final cur = settings.webSearch;
      final wsMap = rawWebSearch is Map<String, dynamic> ? rawWebSearch : const <String, dynamic>{};
      var nextConfigured = cur.tavilyKeyConfigured;
      if (rawWebSearchSecrets is Map<String, dynamic> &&
          rawWebSearchSecrets.containsKey('tavilyApiKey')) {
        final rawKey = rawWebSearchSecrets['tavilyApiKey'];
        nextConfigured = rawKey is String && rawKey.trim().isNotEmpty;
      }
      final nextWs = WebSearchSettings(
        enabled: wsMap['enabled'] as bool? ?? cur.enabled,
        provider: wsMap['provider'] as String? ?? cur.provider,
        defaultMaxResults: (wsMap['defaultMaxResults'] as num?)?.toInt() ?? cur.defaultMaxResults,
        timeoutMs: (wsMap['timeoutMs'] as num?)?.toInt() ?? cur.timeoutMs,
        tavilyKeyConfigured: nextConfigured,
      );
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        thinkingLevel: settings.thinkingLevel,
        userAvatarUrl: settings.userAvatarUrl,
        residentAvatarUrl: settings.residentAvatarUrl,
        circadian: settings.circadian,
        residentSchedule: settings.residentSchedule,
        perception: settings.perception,
        desktopNotifyEnabled: settings.desktopNotifyEnabled,
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
        devices: settings.devices,
        bash: settings.bash,
        webSearch: nextWs,
        mcpServers: settings.mcpServers,
        cinema: settings.cinema,
        tools: settings.tools,
        disabledTools: settings.disabledTools,
      );
    }
    final rawDisabledTools = patch['disabledTools'];
    if (rawDisabledTools is List<dynamic>) {
      final nextDisabled = rawDisabledTools.whereType<String>().toList(growable: false);
      final nextTools = settings.tools
          .map(
            (t) => ToolCatalogItemView(
              name: t.name,
              tier: t.tier,
              category: t.category,
              security: t.security,
              description: t.description,
              locked: t.locked,
              enabled: t.locked ? true : !nextDisabled.contains(t.name),
            ),
          )
          .toList(growable: false);
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        thinkingLevel: settings.thinkingLevel,
        userAvatarUrl: settings.userAvatarUrl,
        residentAvatarUrl: settings.residentAvatarUrl,
        circadian: settings.circadian,
        residentSchedule: settings.residentSchedule,
        perception: settings.perception,
        desktopNotifyEnabled: settings.desktopNotifyEnabled,
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
        devices: settings.devices,
        bash: settings.bash,
        webSearch: settings.webSearch,
        mcpServers: settings.mcpServers,
        cinema: settings.cinema,
        tools: nextTools,
        disabledTools: nextDisabled,
      );
    }
    final rawBash = patch['bash'];
    if (rawBash is Map<String, dynamic>) {
      final rawDirs = rawBash['allowedDirs'];
      final nextBash = BashSettings(
        allowedDirs: rawDirs is List<dynamic>
            ? rawDirs.whereType<String>().map((d) => d.trim()).where((d) => d.isNotEmpty).toList(growable: false)
            : settings.bash.allowedDirs,
        deskDir: settings.bash.deskDir,
        timeoutMs: (rawBash['timeoutMs'] as num?)?.toInt() ?? settings.bash.timeoutMs,
        maxOutputChars: (rawBash['maxOutputChars'] as num?)?.toInt() ?? settings.bash.maxOutputChars,
      );
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        thinkingLevel: settings.thinkingLevel,
        userAvatarUrl: settings.userAvatarUrl,
        residentAvatarUrl: settings.residentAvatarUrl,
        circadian: settings.circadian,
        residentSchedule: settings.residentSchedule,
        perception: settings.perception,
        desktopNotifyEnabled: settings.desktopNotifyEnabled,
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
        devices: settings.devices,
        bash: nextBash,
        mcpServers: settings.mcpServers,
        cinema: settings.cinema,
      );
    }
    final rawCinema = patch['cinema'];
    if (rawCinema is Map<String, dynamic>) {
      final cur = settings.cinema;
      final rawArgs = rawCinema['args'];
      final nextCinema = CinemaSettings(
        bridgeUrl: rawCinema['bridgeUrl'] as String? ?? cur.bridgeUrl,
        timeoutMs: (rawCinema['timeoutMs'] as num?)?.toInt() ?? cur.timeoutMs,
        syncPauseResume: rawCinema['syncPauseResume'] as bool? ?? cur.syncPauseResume,
        autoStart: rawCinema['autoStart'] as bool? ?? cur.autoStart,
        command: rawCinema['command'] as String? ?? cur.command,
        args: rawArgs is List<dynamic>
            ? rawArgs.whereType<String>().toList(growable: false)
            : cur.args,
        cwd: rawCinema.containsKey('cwd')
            ? ((rawCinema['cwd'] as String?)?.trim().isNotEmpty == true
                ? (rawCinema['cwd'] as String).trim()
                : null)
            : cur.cwd,
        startTimeoutMs:
            (rawCinema['startTimeoutMs'] as num?)?.toInt() ?? cur.startTimeoutMs,
        stopOnEnd: rawCinema['stopOnEnd'] as bool? ?? cur.stopOnEnd,
        relayEnabled: rawCinema['relayEnabled'] as bool? ?? cur.relayEnabled,
        relayPollIntervalSec: (rawCinema['relayPollIntervalSec'] as num?)?.toInt() ??
            cur.relayPollIntervalSec,
        relayThreshold: (rawCinema['relayThreshold'] as num?)?.toInt() ?? cur.relayThreshold,
        relayMaxChars: (rawCinema['relayMaxChars'] as num?)?.toInt() ?? cur.relayMaxChars,
        proactiveCommentEnabled:
            rawCinema['proactiveCommentEnabled'] as bool? ?? cur.proactiveCommentEnabled,
        proactiveCooldownMin: (rawCinema['proactiveCooldownMin'] as num?)?.toInt() ??
            cur.proactiveCooldownMin,
      );
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        thinkingLevel: settings.thinkingLevel,
        userAvatarUrl: settings.userAvatarUrl,
        residentAvatarUrl: settings.residentAvatarUrl,
        circadian: settings.circadian,
        residentSchedule: settings.residentSchedule,
        perception: settings.perception,
        desktopNotifyEnabled: settings.desktopNotifyEnabled,
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
        devices: settings.devices,
        mcpServers: settings.mcpServers,
        cinema: nextCinema,
      );
    }
    final rawLlm = patch['llm'];
    if (rawLlm is Map<String, dynamic>) {
      final rawProviders = rawLlm['providers'];
      if (rawProviders is Map<String, dynamic>) {
        final nextProviders = Map<String, ProviderSettingsView>.from(settings.providers);
        final rawCreds = patch['credentials'];
        final credsMap = rawCreds is Map<String, dynamic> ? rawCreds : const <String, dynamic>{};
        for (final entry in rawProviders.entries) {
          if (entry.value is! Map<String, dynamic>) continue;
          final pMap = entry.value as Map<String, dynamic>;
          final credEntry = credsMap[entry.key];
          final hasKey = credEntry is Map<String, dynamic> &&
              ((credEntry['apiKey'] as String?)?.trim().isNotEmpty == true);
          final kind = pMap['kind'] as String? ?? 'openai';
          final vProj = (pMap['vertexProject'] as String?)?.trim();
          final vLoc = (pMap['vertexLocation'] as String?)?.trim();
          final hasAdc = kind == 'google-vertex' &&
              vProj != null &&
              vProj.isNotEmpty &&
              vLoc != null &&
              vLoc.isNotEmpty;
          final prev = nextProviders[entry.key];
          final configured = hasKey || hasAdc || (prev?.authStatus == 'configured');
          nextProviders[entry.key] = ProviderSettingsView.fromJson(entry.key, {...pMap, 'authStatus': configured ? 'configured' : 'unset'});
        }
        settings = SettingsSnapshot(
          timezone: settings.timezone,
          providers: nextProviders,
          chatSlot: settings.chatSlot,
          thinkingEnabled: settings.thinkingEnabled,
          thinkingLevel: settings.thinkingLevel,
          circadian: settings.circadian,
          residentSchedule: settings.residentSchedule,
          perception: settings.perception,
          desktopNotifyEnabled: settings.desktopNotifyEnabled,
          webhookEnabled: settings.webhookEnabled,
          webhookUrl: settings.webhookUrl,
          devices: settings.devices,
          mcpServers: settings.mcpServers,
          cinema: settings.cinema,
        );
      }
    }
    final revokeIds = patch['revokeDeviceIds'];
    if (revokeIds is List<dynamic> && revokeIds.isNotEmpty) {
      revokeCount += 1;
      lastRevokedDeviceId = revokeIds.first as String;
      settings = SettingsSnapshot(
        timezone: settings.timezone,
        providers: settings.providers,
        chatSlot: settings.chatSlot,
        thinkingEnabled: settings.thinkingEnabled,
        circadian: settings.circadian,
        residentSchedule: settings.residentSchedule,
        perception: settings.perception,
        desktopNotifyEnabled: settings.desktopNotifyEnabled,
        webhookEnabled: settings.webhookEnabled,
        webhookUrl: settings.webhookUrl,
        devices: settings.devices
            .where((d) => !revokeIds.contains(d.deviceId))
            .toList(growable: false),
        mcpServers: settings.mcpServers,
      );
    }
    final rawMemoryMcp = patch['memoryMcp'];
    if (rawMemoryMcp is Map<String, dynamic>) {
      final cur = settings.memoryMcp;
      final rawDisabled = rawMemoryMcp['disabledTools'];
      final nextMemoryMcp = MemoryMcpSettings(
        enabled: rawMemoryMcp['enabled'] as bool? ?? cur.enabled,
        accessMode: rawMemoryMcp['accessMode'] as String? ?? cur.accessMode,
        allowRemote: rawMemoryMcp['allowRemote'] as bool? ?? cur.allowRemote,
        protectCoreFiles:
            rawMemoryMcp['protectCoreFiles'] as bool? ?? cur.protectCoreFiles,
        maxOutputChars:
            (rawMemoryMcp['maxOutputChars'] as num?)?.toInt() ??
                cur.maxOutputChars,
        disabledTools: rawDisabled is List<dynamic>
            ? rawDisabled.whereType<String>().toList(growable: false)
            : cur.disabledTools,
        replayToolsEnabled:
            rawMemoryMcp['replayToolsEnabled'] as bool? ??
                cur.replayToolsEnabled,
        tokens: cur.tokens,
      );
      settings = settings.copyWith(memoryMcp: nextMemoryMcp);
    }
    if (patch.containsKey('recallEvalMode') ||
        patch.containsKey('recallEvalNoticeResident')) {
      settings = settings.copyWith(
        recallEvalMode: patch['recallEvalMode'] as bool?,
        recallEvalNoticeResident: patch['recallEvalNoticeResident'] as bool?,
      );
    }
    return settings;
  }

  @override
  Future<void> updateLlmSettings(
    ConnectionProfile profile, {
    required String providerKind,
    required String modelName,
    String? baseUrl,
    String? apiKey,
  }) async {}

  @override
  Future<void> revokeDevice(ConnectionProfile profile, String deviceId) async {
    revokeCount += 1;
    lastRevokedDeviceId = deviceId;
  }

  @override
  Future<DoorStatus> getDoor(ConnectionProfile profile) async => door;

  String? activeTurnId;
  ActiveTurnState? activeTurn;
  int? latestStreamSeq;
  String? lastOpenedEventId;

  @override
  Future<HistoryPage> getHistory(
    ConnectionProfile profile, {
    String? beforeId,
    int limit = 50,
  }) async {
    historyFetchCount += 1;
    return HistoryPage(
      items: List<TimelineItem>.from(history),
      hasMore: false,
      latestEventSeq: history.isEmpty ? 0 : history.last.seq,
      activeTurnId: activeTurnId,
      activeTurn: activeTurn,
      latestStreamSeq: latestStreamSeq,
    );
  }

  @override
  Future<UploadedMedia> uploadMedia(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    mediaUploadCount += 1;
    return UploadedMedia(
      hash: 'a' * 64,
      url: '/api/v1/media/${'a' * 64}',
      mimeType: mimeType,
      size: bytes.length,
    );
  }

  @override
  Future<List<StickerView>> listStickers(ConnectionProfile profile) async {
    return List<StickerView>.from(stickers);
  }

  @override
  Future<StickerView> uploadSticker(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
    required String id,
    required String label,
    String pack = 'default',
  }) async {
    throw const ApiException(
      statusCode: 404,
      code: 'HTTP_404',
      message: '未启用',
    );
  }

  @override
  Future<SendMessageResult> sendMessage(
    ConnectionProfile profile, {
    required String clientMessageId,
    required String content,
    List<String>? attachments,
    String? stickerId,
    VideoClipInfo? videoClip,
    VoiceClipInfo? voiceClip,
    bool urgent = false,
    bool doorNote = false,
  }) async {
    if (failNextSend) {
      failNextSend = false;
      throw const ApiException(
        statusCode: 502,
        code: 'SEND_FAILED',
        message: '模拟发送失败',
      );
    }
    sentPayloads.add({
      'content': content,
      'attachments': attachments,
      'stickerId': stickerId,
      'videoClip': videoClip?.toJson(),
      'voiceClip': voiceClip?.toJson(),
      'urgent': urgent,
      'doorNote': doorNote,
    });
    final isUrgentBypass = door.state == DoorState.closed && urgent;
    final isDoorNote = (doorNote || door.state.isDoorNoteMode) && !isUrgentBypass;
    final nextSeq = (history.isEmpty ? 0 : history.last.seq) + 1;
    StickerView? matchedSticker;
    if (stickerId != null) {
      for (final s in stickers) {
        if (s.id == stickerId) {
          matchedSticker = s;
          break;
        }
      }
    }
    final msg = TimelineItem(
      id: 'ev_$nextSeq',
      seq: nextSeq,
      sessionId: 'sess_1',
      turnId: isDoorNote ? null : 'turn_$nextSeq',
      clientMessageId: clientMessageId,
      role: 'user',
      kind: isDoorNote ? 'door_note' : 'chat',
      content: content,
      attachments: attachments ?? const <String>[],
      sticker: matchedSticker,
      videoClip: videoClip,
      voiceClip: voiceClip,
      urgent: isUrgentBypass,
      createdAt: 1795046400000 + nextSeq * 1000,
    );
    history.add(msg);
    return SendMessageResult(
      message: msg,
      deliveredAs: isDoorNote ? 'door_note' : 'chat',
      turnId: msg.turnId,
    );
  }

  @override
  Future<String> retryTurn(ConnectionProfile profile, String turnId) async {
    retriedTurnIds.add(turnId);
    return 'turn_retry_${retriedTurnIds.length}';
  }

  @override
  Future<WrapUpResult> wrapUpSession(ConnectionProfile profile) async {
    wrapUpCallCount += 1;
    return WrapUpResult(
      oldSessionId: 'sess_1',
      newSessionId: 'sess_${wrapUpCallCount + 1}',
      queued: false,
      wrapped: true,
    );
  }

  @override
  Future<void> deleteMessage(ConnectionProfile profile, String messageId) async {
    history.removeWhere((e) => e.id == messageId);
  }

  final List<String> retriedCinemaDigestIds = <String>[];

  @override
  Future<void> retryAttachmentDigest(
    ConnectionProfile profile,
    String messageId, {
    String? kind,
  }) async {
    if (kind == 'cinema') {
      retriedCinemaDigestIds.add(messageId);
    } else {
      retriedDigestIds.add(messageId);
    }
  }

  @override
  Future<TimelineItem> retractMessage(
    ConnectionProfile profile,
    String messageId,
  ) async {
    retractedIds.add(messageId);
    final idx = history.indexWhere((e) => e.id == messageId);
    if (idx < 0) {
      throw const ApiException(statusCode: 404, code: 'NOT_FOUND', message: '未找到消息');
    }
    final old = history[idx];
    final updated = TimelineItem(
      id: old.id,
      seq: old.seq,
      sessionId: old.sessionId,
      turnId: old.turnId,
      role: old.role,
      kind: old.kind,
      content: '',
      retracted: true,
      retractedBy: 'user',
      createdAt: old.createdAt,
    );
    history[idx] = updated;
    return updated;
  }

  @override
  Future<int?> openShare(ConnectionProfile profile, String shareId) async {
    openedShareIds.add(shareId);
    return 1795046900000;
  }

  @override
  Future<int?> openDoorNote(ConnectionProfile profile, String messageId) async {
    openedDoorNoteIds.add(messageId);
    return 1795046900000;
  }

  @override
  Future<UserStatus> getUserStatus(ConnectionProfile profile) async => userStatus;

  @override
  Future<UserStatus> updateUserStatus(
    ConnectionProfile profile, {
    String? moodText,
    bool clearMood = false,
    bool? undisturbed,
  }) async {
    userStatus = userStatus.copyWith(
      moodText: moodText,
      clearMood: clearMood,
      undisturbed: undisturbed,
      updatedAt: 1795046900000,
    );
    return userStatus;
  }

  @override
  Future<TimelineItem> editMessage(
    ConnectionProfile profile,
    String messageId,
    String content,
  ) async {
    final idx = history.indexWhere((e) => e.id == messageId);
    if (idx < 0) {
      throw const ApiException(statusCode: 404, code: 'NOT_FOUND', message: '未找到消息');
    }
    final old = history[idx];
    final updated = TimelineItem(
      id: '${old.id}_v2',
      seq: old.seq,
      sessionId: old.sessionId,
      turnId: 'turn_edited',
      groupId: old.groupId ?? 'grp_${old.id}',
      version: old.version + 1,
      versionCount: old.versionCount + 1,
      role: old.role,
      kind: old.kind,
      content: content,
      createdAt: old.createdAt,
    );
    history[idx] = updated;
    return updated;
  }

  @override
  Future<void> rerollMessage(ConnectionProfile profile, String messageId) async {}

  @override
  Future<TimelineItem> switchMessageVersion(
    ConnectionProfile profile,
    String messageId,
    int version,
  ) async {
    switchedVersions.add({'messageId': messageId, 'version': version});
    final existing = history.firstWhere((e) => e.id == messageId);
    final updated = TimelineItem(
      id: existing.id,
      seq: existing.seq,
      sessionId: existing.sessionId,
      turnId: existing.turnId,
      groupId: existing.groupId,
      version: version,
      versionCount: existing.versionCount,
      role: existing.role,
      kind: existing.kind,
      content: '第 $version 版回复内容',
      createdAt: existing.createdAt,
    );
    final idx = history.indexWhere((e) => e.id == messageId);
    history[idx] = updated;
    return updated;
  }

  @override
  Future<void> abortTurn(ConnectionProfile profile, String turnId) async {
    abortedTurnIds.add(turnId);
  }

  @override
  Future<List<RecallTraceItem>> getTurnRecall(
    ConnectionProfile profile,
    String turnId,
  ) async {
    recallFetchCount += 1;
    return recallByTurn[turnId] ?? const <RecallTraceItem>[];
  }

  @override
  Future<TurnRecallSnapshot> getTurnRecallDetail(
    ConnectionProfile profile,
    String turnId,
  ) async {
    recallFetchCount += 1;
    return TurnRecallSnapshot(
      items: recallByTurn[turnId] ?? const <RecallTraceItem>[],
      log: recallLogByTurn[turnId],
    );
  }

  @override
  Future<void> submitRecallFeedback(
    ConnectionProfile profile, {
    required String turnId,
    required String verdict,
    String? cardPath,
    String? note,
  }) async {
    feedbackSubmitted.add({
      'turnId': turnId,
      'verdict': verdict,
      'cardPath': cardPath,
      'note': note,
    });
  }

  @override
  Future<ActivitySessionView?> getActiveActivity(ConnectionProfile profile) async {
    return activeActivity;
  }

  @override
  Future<CinemaBridgeInfo?> getCinemaBridgeStatus(ConnectionProfile profile) async {
    cinemaBridgeProbeCount += 1;
    return cinemaBridgeInfo;
  }

  final List<String> startedCinemaModes = <String>[];
  final List<String> switchedCinemaWatchModes = <String>[];

  @override
  Future<CinemaStartResult> startCinemaActivity(
    ConnectionProfile profile, {
    String? title,
    String mode = 'together',
  }) async {
    startedCinemaModes.add(mode);
    final now = DateTime.now().millisecondsSinceEpoch;
    final bridge = cinemaStartBridgeOverride ?? cinemaBridgeInfo;
    final session = ActivitySessionView(
      id: 'act-started',
      slug: 'cinema',
      title: (title != null && title.isNotEmpty)
          ? title
          : (mode == 'solo' ? '独看记录' : '测试剧集'),
      topicHint: '测试剧集',
      status: 'active',
      startedAt: now,
      lastHeartbeatAt: now,
      metadata: {
        'watchMode': mode == 'solo' ? 'solo' : 'together',
        'progress': '12:03 / 45:00',
        'bridgeConnected': bridge.reachable,
      },
    );
    activeActivity = session;
    return CinemaStartResult(session: session, bridge: bridge);
  }

  @override
  Future<ActivitySessionView> setCinemaWatchMode(
    ConnectionProfile profile,
    String mode, {
    String? sessionId,
  }) async {
    switchedCinemaWatchModes.add(mode);
    final cur = activeActivity;
    final now = DateTime.now().millisecondsSinceEpoch;
    final nextMeta = Map<String, dynamic>.from(cur?.metadata ?? const <String, dynamic>{});
    nextMeta['watchMode'] = mode == 'solo' ? 'solo' : 'together';
    if (mode == 'solo') {
      nextMeta['overlayMode'] = false;
    }
    final updated = ActivitySessionView(
      id: cur?.id ?? sessionId ?? 'act-started',
      slug: cur?.slug ?? 'cinema',
      title: cur?.title ?? '测试剧集',
      topicHint: cur?.topicHint ?? '测试剧集',
      status: 'active',
      startedAt: cur?.startedAt ?? now,
      lastHeartbeatAt: now,
      metadata: nextMeta,
    );
    activeActivity = updated;
    return updated;
  }

  CinemaWindowList cinemaWindowList = const CinemaWindowList(
    windows: [
      CinemaWindowItem(windowId: 101, owner: 'IINA', title: '测试剧集 第1集'),
    ],
  );
  Future<CinemaWindowList> Function()? cinemaWindowsLoader;
  final List<int> selectedCinemaWindows = <int>[];
  final List<String> selectedCinemaModes = <String>[];

  @override
  Future<CinemaWindowList> listCinemaWindows(ConnectionProfile profile) async {
    if (cinemaWindowsLoader != null) {
      return cinemaWindowsLoader!();
    }
    return cinemaWindowList;
  }

  @override
  Future<void> selectCinemaWindow(ConnectionProfile profile, int windowId) async {
    selectedCinemaWindows.add(windowId);
  }

  @override
  Future<void> setCinemaMode(ConnectionProfile profile, String mode) async {
    selectedCinemaModes.add(mode);
    if (activeActivity != null) {
      final resolvedMode = mode == 'auto' ? 'drama' : mode;
      activeActivity = ActivitySessionView(
        id: activeActivity!.id,
        slug: activeActivity!.slug,
        title: activeActivity!.title,
        topicHint: activeActivity!.topicHint,
        status: activeActivity!.status,
        startedAt: activeActivity!.startedAt,
        lastHeartbeatAt: activeActivity!.lastHeartbeatAt,
        metadata: <String, dynamic>{
          ...activeActivity!.metadata,
          'contentMode': resolvedMode,
          'contentModeOverride': mode,
        },
      );
    }
  }

  final List<bool> overlayModeCalls = <bool>[];

  @override
  Future<void> setCinemaOverlayMode(
    ConnectionProfile profile, {
    required bool enabled,
    String? sessionId,
  }) async {
    overlayModeCalls.add(enabled);
    if (activeActivity != null) {
      activeActivity = ActivitySessionView(
        id: activeActivity!.id,
        slug: activeActivity!.slug,
        title: activeActivity!.title,
        topicHint: activeActivity!.topicHint,
        status: activeActivity!.status,
        startedAt: activeActivity!.startedAt,
        lastHeartbeatAt: activeActivity!.lastHeartbeatAt,
        metadata: <String, dynamic>{
          ...activeActivity!.metadata,
          'overlayMode': enabled,
        },
      );
    }
  }

  List<CinemaCharacterItem> cinemaCharacters = <CinemaCharacterItem>[];
  List<CinemaCharacterProposal> cinemaProposals = <CinemaCharacterProposal>[];
  final List<Map<String, dynamic>> decidedCinemaProposals = <Map<String, dynamic>>[];
  final List<String> deletedCinemaCharacters = <String>[];

  @override
  Future<void> endCinemaActivity(
    ConnectionProfile profile, {
    String? sessionId,
  }) async {
    if (sessionId != null) endedCinemaIds.add(sessionId);
    activeActivity = null;
    cinemaProposals = <CinemaCharacterProposal>[];
  }

  @override
  Future<CinemaCharactersSnapshot> listCinemaCharacters(
    ConnectionProfile profile, {
    String? drama,
  }) async {
    return CinemaCharactersSnapshot(
      drama: drama ?? activeActivity?.title ?? '',
      characters: List<CinemaCharacterItem>.from(cinemaCharacters),
      proposals: List<CinemaCharacterProposal>.from(cinemaProposals),
    );
  }

  @override
  Future<void> deleteCinemaCharacter(
    ConnectionProfile profile,
    String name, {
    String? drama,
  }) async {
    deletedCinemaCharacters.add(name);
    cinemaCharacters = cinemaCharacters.where((c) => c.name != name).toList();
  }

  @override
  Future<List<CinemaCharacterProposal>> decideCinemaProposal(
    ConnectionProfile profile,
    String proposalId, {
    required String action,
    String? name,
    String? aliases,
    String? visualTraits,
    String? currentOutfit,
    String? speechRelations,
  }) async {
    decidedCinemaProposals.add(<String, dynamic>{
      'id': proposalId,
      'action': action,
      if (name != null) 'name': name,
      if (aliases != null) 'aliases': aliases,
      if (visualTraits != null) 'visualTraits': visualTraits,
      if (currentOutfit != null) 'currentOutfit': currentOutfit,
      if (speechRelations != null) 'speechRelations': speechRelations,
    });
    cinemaProposals = cinemaProposals.where((p) => p.id != proposalId).toList();
    if (action != 'reject' && name != null && name.isNotEmpty) {
      cinemaCharacters = [
        ...cinemaCharacters.where((c) => c.name != name),
        CinemaCharacterItem(
          name: name,
          drama: activeActivity?.title ?? '',
          aliases: aliases ?? '',
          visualTraits: visualTraits ?? '',
          currentOutfit: currentOutfit ?? '',
          speechRelations: speechRelations ?? '',
        ),
      ];
    }
    return List<CinemaCharacterProposal>.from(cinemaProposals);
  }

  CinemaCastCandidatesResponse? cinemaCastCandidatesResponse;
  CinemaCastCandidatesResponse Function({
    String? drama,
    String? query,
    int? tmdbId,
    String? mediaType,
  })? cinemaCastCandidatesHandler;
  final List<Map<String, dynamic>> importedCinemaCastBatches = <Map<String, dynamic>>[];

  @override
  Future<CinemaCastCandidatesResponse> fetchCinemaCastCandidates(
    ConnectionProfile profile, {
    String? drama,
    String? query,
    int? tmdbId,
    String? mediaType,
    int limit = 20,
  }) async {
    if (cinemaCastCandidatesHandler != null) {
      return cinemaCastCandidatesHandler!(
        drama: drama,
        query: query,
        tmdbId: tmdbId,
        mediaType: mediaType,
      );
    }
    if (cinemaCastCandidatesResponse != null) {
      return cinemaCastCandidatesResponse!;
    }
    return CinemaCastCandidatesResponse(
      keyConfigured: hubTmdbKeyConfigured,
      drama: drama ?? activeActivity?.title ?? '',
    );
  }

  @override
  Future<CinemaBindResult> bindCinemaTmdb(
    ConnectionProfile profile, {
    required int tmdbId,
    required String mediaType,
    String? sourceAlias,
    String? titleHint,
  }) async {
    return CinemaBindResult(
      drama: (titleHint ?? sourceAlias ?? activeActivity?.title ?? '').trim(),
      itemId: 'hub-bound-$tmdbId',
      tmdbId: tmdbId,
      mediaType: mediaType,
    );
  }

  @override
  Future<CinemaCastImportResult> importCinemaCast(
    ConnectionProfile profile, {
    String? drama,
    bool overwriteAvatar = false,
    int? bindTmdbId,
    String? bindMediaType,
    String? bindSourceAlias,
    String? bindTitleHint,
    required List<CinemaCastImportItem> items,
  }) async {
    importedCinemaCastBatches.add(<String, dynamic>{
      'drama': drama,
      'overwriteAvatar': overwriteAvatar,
      if (bindTmdbId != null) 'bindTmdbId': bindTmdbId,
      if (bindMediaType != null) 'bindMediaType': bindMediaType,
      if (bindSourceAlias != null) 'bindSourceAlias': bindSourceAlias,
      if (bindTitleHint != null) 'bindTitleHint': bindTitleHint,
      'items': items.map((e) => e.toJson()).toList(growable: false),
    });
    final targetDrama = drama ?? activeActivity?.title ?? '';
    var created = 0;
    var updated = 0;
    for (final it in items) {
      final exists = cinemaCharacters.any((c) => c.name == it.name);
      if (exists) {
        updated += 1;
      } else {
        created += 1;
        cinemaCharacters.add(
          CinemaCharacterItem(
            name: it.name,
            drama: targetDrama,
            aliases: it.aliases,
            hasAvatar: it.profilePath != null,
            avatarSource: 'manual',
          ),
        );
      }
    }
    return CinemaCastImportResult(
      drama: targetDrama,
      imported: items.length,
      created: created,
      updated: updated,
      skipped: 0,
      characters: List<CinemaCharacterItem>.from(cinemaCharacters),
    );
  }

  @override
  Future<UsageStatsSnapshot> getUsageStats(ConnectionProfile profile, {int? days}) async =>
      usageStats;

  List<DiscoveredModelView> discoveredModels = const <DiscoveredModelView>[];

  @override
  Future<List<DiscoveredModelView>> listLlmModels(
    ConnectionProfile profile, {
    String? provider,
  }) async =>
      provider == null
          ? discoveredModels
          : discoveredModels.where((m) => m.provider == provider).toList(growable: false);

  @override
  Future<ModelCatalogSyncResult> syncModelCatalog(ConnectionProfile profile) async =>
      const ModelCatalogSyncResult(ok: true, count: 16, updatedAt: 1700000000000);

  final List<List<String>?> llmTestProbeCalls = <List<String>?>[];
  LlmTestResult? nextLlmTestResult;

  @override
  Future<LlmTestResult> testLlmModel(
    ConnectionProfile profile, {
    required String provider,
    required String model,
    List<String>? probe,
    bool force = false,
  }) async {
    llmTestCount += 1;
    llmTestProbeCalls.add(probe);
    return nextLlmTestResult ?? const LlmTestResult(ok: true, latencyMs: 128);
  }

  final Map<String, OAuthSessionView> oauthSessions = <String, OAuthSessionView>{};
  final List<String> disconnectedOAuthProviders = <String>[];

  @override
  Future<OAuthSessionView> startLlmOAuth(
    ConnectionProfile profile, {
    required String kind,
    String? providerId,
  }) async {
    final pid = (providerId != null && providerId.isNotEmpty) ? providerId : kind;
    final sid = 'oauth_sess_${oauthSessions.length + 1}';
    final session = OAuthSessionView(
      sessionId: sid,
      kind: kind,
      providerId: pid,
      status: 'awaiting_auth',
      authUrl: 'https://example.invalid/oauth/$kind',
      instructions: '请在浏览器中完成官方授权',
      needsManualCode: true,
    );
    oauthSessions[sid] = session;
    return session;
  }

  @override
  Future<OAuthSessionView> getLlmOAuthSession(
    ConnectionProfile profile,
    String sessionId,
  ) async {
    return oauthSessions[sessionId] ??
        OAuthSessionView(
          sessionId: sessionId,
          kind: 'openai',
          providerId: 'openai',
          status: 'failed',
          error: '会话不存在',
        );
  }

  @override
  Future<void> submitLlmOAuthInput(
    ConnectionProfile profile, {
    required String sessionId,
    required String input,
  }) async {
    final cur = oauthSessions[sessionId];
    if (cur == null) return;
    oauthSessions[sessionId] = OAuthSessionView(
      sessionId: cur.sessionId,
      kind: cur.kind,
      providerId: cur.providerId,
      status: 'succeeded',
      progressMessage: '授权成功',
    );
    final nextProviders = Map<String, ProviderSettingsView>.from(settings.providers);
    nextProviders[cur.providerId] = ProviderSettingsView(
      id: cur.providerId,
      kind: cur.kind,
      authMode: 'oauth',
      authStatus: 'configured',
      baseUrl: cur.kind == 'openrouter'
          ? 'https://openrouter.ai/api/v1'
          : 'https://api.openai.com/v1',
    );
    settings = SettingsSnapshot(
      timezone: settings.timezone,
      providers: nextProviders,
      chatSlot: settings.chatSlot,
      thinkingEnabled: settings.thinkingEnabled,
      thinkingLevel: settings.thinkingLevel,
      circadian: settings.circadian,
      desktopNotifyEnabled: settings.desktopNotifyEnabled,
      devices: settings.devices,
    );
  }

  @override
  Future<void> cancelLlmOAuthSession(
    ConnectionProfile profile,
    String sessionId,
  ) async {
    final cur = oauthSessions[sessionId];
    if (cur != null && !cur.isTerminal) {
      oauthSessions[sessionId] = OAuthSessionView(
        sessionId: cur.sessionId,
        kind: cur.kind,
        providerId: cur.providerId,
        status: 'cancelled',
      );
    }
  }

  @override
  Future<SettingsSnapshot> disconnectLlmOAuth(
    ConnectionProfile profile,
    String providerId,
  ) async {
    disconnectedOAuthProviders.add(providerId);
    final nextProviders = Map<String, ProviderSettingsView>.from(settings.providers);
    final existing = nextProviders[providerId];
    if (existing != null) {
      nextProviders[providerId] = ProviderSettingsView(
        id: existing.id,
        kind: existing.kind,
        authMode: existing.authMode,
        authStatus: 'unset',
        baseUrl: existing.baseUrl,
        models: existing.models,
      );
    }
    settings = SettingsSnapshot(
      timezone: settings.timezone,
      providers: nextProviders,
      chatSlot: settings.chatSlot,
      thinkingEnabled: settings.thinkingEnabled,
      thinkingLevel: settings.thinkingLevel,
      circadian: settings.circadian,
      desktopNotifyEnabled: settings.desktopNotifyEnabled,
      devices: settings.devices,
    );
    return settings;
  }

  @override
  Future<NotificationTestResult> testNotifications(ConnectionProfile profile) async {
    notificationTestCount += 1;
    return const NotificationTestResult(sentChannels: ['bark', 'ntfy'], failedChannels: []);
  }

  @override
  Future<String> uploadAvatar(
    ConnectionProfile profile, {
    required String who,
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    uploadedAvatars.add(who);
    final url = '/api/v1/media/avatar_$who';
    settings = SettingsSnapshot(
      timezone: settings.timezone,
      providers: settings.providers,
      chatSlot: settings.chatSlot,
      thinkingEnabled: settings.thinkingEnabled,
      thinkingLevel: settings.thinkingLevel,
      userAvatarUrl: who == 'user' ? url : settings.userAvatarUrl,
      residentAvatarUrl: who == 'resident' ? url : settings.residentAvatarUrl,
      circadian: settings.circadian,
      desktopNotifyEnabled: settings.desktopNotifyEnabled,
      webhookEnabled: settings.webhookEnabled,
      webhookUrl: settings.webhookUrl,
      devices: settings.devices,
    );
    return url;
  }

  @override
  Future<List<McpPresetView>> getMcpPresets(ConnectionProfile profile) async => mcpPresets;

  @override
  Future<McpServerView?> reconnectMcpServer(ConnectionProfile profile, String serverId) async {
    reconnectedMcpIds.add(serverId);
    for (final s in settings.mcpServers) {
      if (s.id == serverId) return s;
    }
    return null;
  }

  @override
  Future<void> resolveToolApproval(
    ConnectionProfile profile, {
    required String turnId,
    required String approvalId,
    required String decision,
    String scope = 'once',
  }) async {
    resolvedApprovals.add({
      'turnId': turnId,
      'approvalId': approvalId,
      'decision': decision,
      'scope': scope,
    });
  }

  @override
  Future<void> resolveAskUser(
    ConnectionProfile profile, {
    required String turnId,
    required String askId,
    required String action,
    List<String>? selectedOptions,
    String? text,
    String? reason,
  }) async {
    resolvedAskUsers.add({
      'turnId': turnId,
      'askId': askId,
      'action': action,
      if (selectedOptions != null) 'selectedOptions': selectedOptions,
      if (text != null) 'text': text,
      if (reason != null) 'reason': reason,
    });
  }

  @override
  Future<PerceptionLedgerView> getPerceptionLedger(
    ConnectionProfile profile, {
    int limit = 50,
  }) async =>
      perceptionLedger;

  @override
  Future<void> reportPerception(
    ConnectionProfile profile,
    Map<String, dynamic> payload,
  ) async {
    reportedPerceptions.add(Map<String, dynamic>.from(payload));
  }

  @override
  Future<int> clearPerceptionLedger(
    ConnectionProfile profile,
    String scope,
  ) async {
    clearedPerceptionScopes.add(scope);
    final prevCount = perceptionLedger.recentEvents.length;
    if (scope == 'all') {
      perceptionLedger = PerceptionLedgerView(
        enabled: perceptionLedger.enabled,
        sources: perceptionLedger.sources,
        snapshot: const <String, dynamic>{},
        counts: const <String, int>{},
        recentEvents: const <PerceptionLedgerEntryView>[],
        triggerCount: perceptionLedger.triggerCount,
      );
      return prevCount;
    }
    final domains = scope == 'mobile' ? const {'place', 'phone'} : {scope};
    final remaining = perceptionLedger.recentEvents
        .where((e) => !domains.contains(e.domain))
        .toList(growable: false);
    final nextCounts = Map<String, int>.from(perceptionLedger.counts);
    for (final d in domains) {
      nextCounts[d] = 0;
    }
    perceptionLedger = PerceptionLedgerView(
      enabled: perceptionLedger.enabled,
      sources: perceptionLedger.sources,
      snapshot: perceptionLedger.snapshot,
      counts: nextCounts,
      recentEvents: remaining,
      triggerCount: perceptionLedger.triggerCount,
    );
    return prevCount - remaining.length;
  }

  @override
  Future<HabitProfileSummaryView?> recomputeHabitProfile(
    ConnectionProfile profile,
  ) async {
    recomputeHabitCalls += 1;
    if (onRecomputeHabit != null) {
      return onRecomputeHabit!();
    }
    return perceptionLedger.habitProfile;
  }

  @override
  Future<MusicOverviewView> getMusicState(ConnectionProfile profile) async => musicOverview;

  @override
  Future<MusicPlaybackStateView> enqueueMusicRelayNext(
    ConnectionProfile profile, {
    required MusicTrackView track,
    String? note,
  }) async {
    final cur = musicOverview.state;
    final enriched = track.copyWith(
      addedBy: 'user',
      addedNote: note?.trim().isNotEmpty == true ? note!.trim() : null,
      addedAt: DateTime.now().millisecondsSinceEpoch,
    );
    if (cur.currentTrack == null) {
      return updateMusicState(profile, {
        'soundTrackMode': 'music',
        'isPlaying': true,
        'currentTrack': enriched.toJson(),
        'queue': [enriched.toJson()],
      });
    }
    final curId = cur.currentTrack!.id;
    final filtered = cur.queue.where((t) => t.id != enriched.id).toList();
    final curIdx = filtered.indexWhere((t) => t.id == curId);
    final insertIdx = curIdx < 0 ? 0 : curIdx + 1;
    filtered.insert(insertIdx.clamp(0, filtered.length), enriched);
    return updateMusicState(profile, {
      'queue': filtered.map((t) => t.toJson()).toList(growable: false),
    });
  }

  @override
  Future<MusicPlaybackStateView> updateMusicState(
    ConnectionProfile profile,
    Map<String, dynamic> patch,
  ) async {
    musicStatePatches.add(Map<String, dynamic>.from(patch));
    final cur = musicOverview.state;
    var nextTrack = cur.currentTrack;
    var clearTrack = false;
    if (patch.containsKey('currentTrack')) {
      final raw = patch['currentTrack'];
      if (raw is Map<String, dynamic>) {
        nextTrack = MusicTrackView.fromJson(raw);
      } else if (raw == null) {
        clearTrack = true;
      }
    }
    var nextQueue = cur.queue;
    if (patch['queue'] is List<dynamic>) {
      nextQueue = (patch['queue'] as List<dynamic>)
          .whereType<Map<String, dynamic>>()
          .map(MusicTrackView.fromJson)
          .toList(growable: false);
    }
    final nextState = cur.copyWith(
      soundTrackMode: patch['soundTrackMode'] as String? ?? cur.soundTrackMode,
      activeNoiseTrack: patch['activeNoiseTrack'] as String? ?? cur.activeNoiseTrack,
      isPlaying: patch['isPlaying'] as bool? ?? cur.isPlaying,
      currentTrack: nextTrack,
      clearTrack: clearTrack,
      queue: nextQueue,
      playMode: patch['playMode'] as String? ?? cur.playMode,
      positionSec: (patch['positionSec'] as num?)?.toDouble() ?? cur.positionSec,
      durationSec: (patch['durationSec'] as num?)?.toDouble() ?? cur.durationSec,
      emitter: 'client',
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    musicOverview = MusicOverviewView(
      enabled: musicOverview.enabled,
      state: nextState,
      sources: musicOverview.sources,
      neteaseAuth: musicOverview.neteaseAuth,
      localTrackCount: musicOverview.localTrackCount,
    );
    return nextState;
  }

  @override
  Future<List<MusicTrackView>> searchMusic(
    ConnectionProfile profile, {
    required String query,
    String source = 'all',
    int limit = 15,
  }) async {
    if (musicSearchError != null) {
      throw ApiException(statusCode: 503, code: 'UPSTREAM_ERROR', message: musicSearchError!);
    }
    final q = query.trim().toLowerCase();
    return musicSearchResults
        .where(
          (t) =>
              (source == 'all' || t.source == source) &&
              (q.isEmpty ||
                  t.title.toLowerCase().contains(q) ||
                  t.artist.toLowerCase().contains(q)),
        )
        .take(limit)
        .toList(growable: false);
  }

  @override
  Future<MusicTrackView> parseMusicTrack(
    ConnectionProfile profile,
    String trackId,
  ) async {
    if (musicParseOverride != null) {
      return musicParseOverride!(trackId);
    }
    for (final t in [...musicSearchResults, ...musicRecommendTracks, ...musicFmTracks]) {
      if (t.id == trackId) return t;
    }
    final cur = musicOverview.state.currentTrack;
    if (cur != null && cur.id == trackId) return cur;
    return MusicTrackView(
      id: trackId,
      source: trackId.startsWith('local:') ? 'local' : 'netease',
      externalId: trackId,
      title: '测试曲目',
      artist: '测试歌手',
      streamUrl: 'https://example.com/test.mp3',
    );
  }

  @override
  Future<List<MusicPlaylistSummaryView>> getMusicPlaylists(
    ConnectionProfile profile, {
    String source = 'netease',
  }) async {
    musicPlaylistsFetchCount += 1;
    if (source == 'all') return musicPlaylists;
    return musicPlaylists
        .where((p) => p.source == source)
        .toList(growable: false);
  }

  @override
  Future<List<MusicTrackView>> getMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final all = musicPlaylistTracks[playlistId] ?? const <MusicTrackView>[];
    if (offset >= all.length) return const <MusicTrackView>[];
    return all.skip(offset).take(limit).toList(growable: false);
  }

  @override
  Future<MusicPlaylistTracksPageView> getMusicPlaylistTracksPage(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final tracks = await getMusicPlaylistTracks(
      profile,
      playlistId,
      limit: limit,
      offset: offset,
    );
    final total = (musicPlaylistTracks[playlistId] ?? const <MusicTrackView>[]).length;
    return MusicPlaylistTracksPageView(
      tracks: tracks,
      limit: limit,
      offset: offset,
      hasMore: offset + tracks.length < total,
    );
  }

  @override
  Future<List<MusicSearchPlaylistView>> searchMusicPlaylists(
    ConnectionProfile profile, {
    required String query,
    int limit = 15,
  }) async =>
      musicSearchPlaylistsResults.take(limit).toList(growable: false);

  @override
  Future<List<MusicSearchAlbumView>> searchMusicAlbums(
    ConnectionProfile profile, {
    required String query,
    int limit = 15,
  }) async =>
      musicSearchAlbumsResults.take(limit).toList(growable: false);

  @override
  Future<MusicAlbumDetailView> getMusicAlbumDetail(
    ConnectionProfile profile,
    String albumId,
  ) async {
    final hit = musicAlbumDetails[albumId];
    if (hit != null) return hit;
    return MusicAlbumDetailView(
      id: albumId,
      title: '测试专辑',
      artist: '测试歌手',
      tracks: const <MusicTrackView>[],
    );
  }

  @override
  Future<List<MusicRecentSongItemView>> getMusicRecentSongs(
    ConnectionProfile profile, {
    int limit = 50,
  }) async =>
      musicRecentSongs.take(limit).toList(growable: false);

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
    return musicCommentsPages['$id:$sort:$pageNo'] ??
        musicCommentsPages['$id:$sort'] ??
        musicCommentsPages[id] ??
        const MusicCommentsPageView(
          totalCount: 0,
          hasMore: false,
          cursor: '',
          comments: <MusicCommentV2View>[],
        );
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
    return musicCommentFloors[parentCommentId] ??
        const MusicCommentFloorPageView(
          totalCount: 0,
          hasMore: false,
          time: -1,
          comments: <MusicCommentV2View>[],
        );
  }

  @override
  Future<bool> toggleMusicCommentLike(
    ConnectionProfile profile, {
    required String id,
    String resourceType = 'song',
    required String commentId,
    required bool like,
  }) async {
    if (like) {
      musicLikedComments.add(commentId);
    } else {
      musicLikedComments.remove(commentId);
    }
    return true;
  }

  @override
  Future<List<MusicTrackView>> getMusicRecommend(ConnectionProfile profile) async {
    musicRecommendFetchCount += 1;
    return musicRecommendTracks;
  }

  @override
  Future<List<MusicTrackView>> getMusicFm(
    ConnectionProfile profile, {
    List<String> excludeIds = const <String>[],
  }) async =>
      musicFmHandler != null ? await musicFmHandler!() : musicFmTracks;

  @override
  Future<bool> trashMusicFmTrack(ConnectionProfile profile, String trackId) async {
    musicFmTrashedIds.add(trackId);
    return true;
  }

  @override
  Future<List<MusicTrackView>> getMusicIntelligence(
    ConnectionProfile profile, {
    required String trackId,
    required String playlistId,
  }) async {
    musicIntelligenceCalls.add({'trackId': trackId, 'playlistId': playlistId});
    return musicRecommendTracks;
  }

  @override
  Future<List<String>> getMusicLikes(ConnectionProfile profile) async =>
      List<String>.from(musicLikeIds);

  @override
  Future<bool> toggleMusicLike(
    ConnectionProfile profile, {
    required String trackId,
    required bool like,
  }) async {
    if (like) {
      if (!musicLikeIds.contains(trackId)) musicLikeIds.add(trackId);
    } else {
      musicLikeIds.remove(trackId);
    }
    return true;
  }

  @override
  Future<MusicQrView> createMusicQrLogin(ConnectionProfile profile) async =>
      const MusicQrView(
        unikey: 'qr-key-1',
        qrUrl: 'https://music.163.com/login?codekey=qr-key-1',
        qrImg: '',
      );

  @override
  Future<MusicQrCheckView> checkMusicQrLogin(
    ConnectionProfile profile,
    String unikey,
  ) async {
    musicQrPollCount += 1;
    if (musicQrPollCount >= 2) {
      final auth = musicQrLoginResult ??
          const NeteaseAuthStatusView(
            enabled: true,
            isLoggedIn: true,
            nickname: '测试听众',
            userId: 1001,
          );
      musicOverview = MusicOverviewView(
        enabled: musicOverview.enabled,
        state: musicOverview.state,
        sources: musicOverview.sources,
        neteaseAuth: auth,
        localTrackCount: musicOverview.localTrackCount,
      );
      return MusicQrCheckView(code: 803, message: '授权登录成功', auth: auth);
    }
    return const MusicQrCheckView(code: 801, message: '等待扫码');
  }

  @override
  Future<NeteaseAuthStatusView> logoutMusicNetease(ConnectionProfile profile) async {
    const auth = NeteaseAuthStatusView(enabled: true, isLoggedIn: false);
    musicOverview = MusicOverviewView(
      enabled: musicOverview.enabled,
      state: musicOverview.state,
      sources: musicOverview.sources,
      neteaseAuth: auth,
      localTrackCount: musicOverview.localTrackCount,
    );
    return auth;
  }

  // ── Spec 13 Phase 2：持久化递歌与 Psyber 本地音乐库桩实现 ──
  List<MusicHandoverView> musicHandovers = <MusicHandoverView>[];
  final List<Map<String, String>> musicHandoverActions = <Map<String, String>>[];
  ResidentMusicOverviewView residentMusicOverview = const ResidentMusicOverviewView();
  List<ResidentMusicLikeView> residentMusicLikes = <ResidentMusicLikeView>[];
  List<ResidentMusicPlaylistView> residentMusicPlaylists = <ResidentMusicPlaylistView>[];
  Map<String, List<ResidentMusicPlaylistTrackView>> residentMusicPlaylistTracks =
      <String, List<ResidentMusicPlaylistTrackView>>{};
  List<ResidentPodcastSubView> residentPodcastSubs = <ResidentPodcastSubView>[];
  List<ResidentMusicHistoryItemView> residentMusicHistory = <ResidentMusicHistoryItemView>[];

  @override
  Future<MusicHandoversPageView> getMusicHandovers(
    ConnectionProfile profile, {
    String status = 'pending',
    int limit = 20,
  }) async {
    final filtered = status == 'all'
        ? musicHandovers
        : musicHandovers.where((h) => h.status == status).toList(growable: false);
    final pendingCount = musicHandovers.where((h) => h.status == 'pending').length;
    return MusicHandoversPageView(
      handovers: filtered.take(limit).toList(growable: false),
      pendingCount: pendingCount,
    );
  }

  @override
  Future<MusicHandoverView?> actOnMusicHandover(
    ConnectionProfile profile,
    String handoverId, {
    required String action,
  }) async {
    musicHandoverActions.add({'id': handoverId, 'action': action});
    final idx = musicHandovers.indexWhere((h) => h.id == handoverId);
    if (idx < 0) return null;
    final old = musicHandovers[idx];
    final updated = MusicHandoverView(
      id: old.id,
      trackId: old.trackId,
      resourceType: old.resourceType,
      title: old.title,
      artist: old.artist,
      album: old.album,
      coverUrl: old.coverUrl,
      durationSec: old.durationSec,
      mainTrackId: old.mainTrackId,
      note: old.note,
      status: action == 'accept' ? 'accepted' : 'dismissed',
      createdAt: old.createdAt,
      expiresAt: old.expiresAt,
      handledAt: DateTime.now().millisecondsSinceEpoch,
    );
    musicHandovers = [
      ...musicHandovers.sublist(0, idx),
      updated,
      ...musicHandovers.sublist(idx + 1),
    ];
    return updated;
  }

  @override
  Future<ResidentMusicOverviewView> getResidentMusicState(
    ConnectionProfile profile,
  ) async {
    return residentMusicOverview;
  }

  @override
  Future<List<ResidentMusicLikeView>> getResidentMusicLikes(
    ConnectionProfile profile, {
    int limit = 100,
  }) async {
    return residentMusicLikes.take(limit).toList(growable: false);
  }

  @override
  Future<List<ResidentMusicPlaylistView>> getResidentMusicPlaylists(
    ConnectionProfile profile,
  ) async {
    return residentMusicPlaylists;
  }

  @override
  Future<ResidentMusicPlaylistTracksPageView> getResidentMusicPlaylistTracks(
    ConnectionProfile profile,
    String playlistId, {
    int limit = 50,
    int offset = 0,
  }) async {
    final pl = residentMusicPlaylists.firstWhere(
      (p) => p.id == playlistId,
      orElse: () => ResidentMusicPlaylistView(id: playlistId, name: '歌单'),
    );
    final all = residentMusicPlaylistTracks[playlistId] ??
        const <ResidentMusicPlaylistTrackView>[];
    final slice = offset >= all.length
        ? const <ResidentMusicPlaylistTrackView>[]
        : all.skip(offset).take(limit).toList(growable: false);
    return ResidentMusicPlaylistTracksPageView(
      playlist: pl,
      tracks: slice,
      total: all.length,
      limit: limit,
      offset: offset,
      hasMore: offset + slice.length < all.length,
    );
  }

  @override
  Future<List<ResidentPodcastSubView>> getResidentPodcastSubs(
    ConnectionProfile profile,
  ) async {
    return residentPodcastSubs;
  }

  @override
  Future<List<ResidentMusicHistoryItemView>> getResidentMusicHistory(
    ConnectionProfile profile, {
    int limit = 50,
  }) async {
    return residentMusicHistory.take(limit).toList(growable: false);
  }

  // ── 播客（Spec 13 Phase 3）桩实现 ──
  List<PodcastRadioView> subscribedPodcasts = <PodcastRadioView>[];
  List<PodcastRadioView> recommendPodcasts = <PodcastRadioView>[];
  List<PodcastRecentItemView> recentPodcasts = <PodcastRecentItemView>[];
  Map<String, List<PodcastProgramView>> podcastProgramsByRadio = <String, List<PodcastProgramView>>{};
  Map<String, PodcastProgressView> podcastProgressByProgram = <String, PodcastProgressView>{};
  Map<String, PodcastTranscriptStatusView> podcastTranscriptByProgram = <String, PodcastTranscriptStatusView>{};
  final List<Map<String, Object?>> savedPodcastProgressCalls = <Map<String, Object?>>[];

  @override
  Future<List<PodcastRadioView>> getSubscribedPodcasts(ConnectionProfile profile) async {
    return subscribedPodcasts;
  }

  @override
  Future<bool> subscribePodcast(
    ConnectionProfile profile, {
    required String rid,
    required bool subscribe,
  }) async {
    return true;
  }

  @override
  Future<List<PodcastRadioView>> getRecommendPodcasts(
    ConnectionProfile profile, {
    int limit = 20,
  }) async {
    return recommendPodcasts.take(limit).toList(growable: false);
  }

  @override
  Future<List<PodcastRecentItemView>> getRecentPodcasts(
    ConnectionProfile profile, {
    int limit = 20,
  }) async {
    return recentPodcasts.take(limit).toList(growable: false);
  }

  @override
  Future<List<PodcastRadioView>> searchPodcasts(
    ConnectionProfile profile,
    String query, {
    int limit = 20,
  }) async {
    return recommendPodcasts.take(limit).toList(growable: false);
  }

  @override
  Future<List<PodcastProgramView>> searchVoices(
    ConnectionProfile profile,
    String query, {
    int limit = 20,
  }) async {
    return podcastProgramsByRadio.values.expand((e) => e).take(limit).toList(growable: false);
  }

  @override
  Future<PodcastRadioView?> getPodcastDetail(ConnectionProfile profile, String rid) async {
    for (final r in [...subscribedPodcasts, ...recommendPodcasts]) {
      if (r.id == rid) return r;
    }
    return null;
  }

  @override
  Future<PodcastProgramsPageView> getPodcastPrograms(
    ConnectionProfile profile,
    String rid, {
    int limit = 30,
    int offset = 0,
    bool asc = false,
  }) async {
    final all = podcastProgramsByRadio[rid] ?? const <PodcastProgramView>[];
    final ordered = asc ? all.reversed.toList(growable: false) : all;
    final slice = ordered.skip(offset).take(limit).toList(growable: false);
    return PodcastProgramsPageView(
      programs: slice,
      count: all.length,
      hasMore: offset + slice.length < all.length,
      limit: limit,
      offset: offset,
    );
  }

  @override
  Future<PodcastProgressView?> getPodcastProgress(
    ConnectionProfile profile,
    String programId,
  ) async {
    return podcastProgressByProgram[programId];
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
    savedPodcastProgressCalls.add({
      'programId': programId,
      'radioId': radioId,
      'positionSec': positionSec,
      'durationSec': durationSec,
      'completed': completed,
    });
    final next = PodcastProgressView(
      programId: programId,
      radioId: radioId,
      positionSec: positionSec,
      durationSec: durationSec ?? 0,
      completed: completed,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    podcastProgressByProgram[programId] = next;
    return next;
  }

  @override
  Future<PodcastTranscriptStatusView> getPodcastTranscript(
    ConnectionProfile profile,
    String programId,
  ) async {
    return podcastTranscriptByProgram[programId] ??
        PodcastTranscriptStatusView(programId: programId);
  }

  @override
  Future<PodcastTranscriptStatusView> triggerPodcastTranscription(
    ConnectionProfile profile,
    String programId, {
    String? locale,
    bool force = false,
  }) async {
    return podcastTranscriptByProgram[programId] ??
        PodcastTranscriptStatusView(programId: programId, status: 'pending');
  }

  // ── 架子（Activity Hub Phase 1a）桩实现 ──
  bool hubTmdbKeyConfigured = false;
  List<HubItemSummary> hubItems = <HubItemSummary>[];
  Map<String, HubItemDetail> hubDetails = <String, HubItemDetail>{};
  List<HubMusicSearchCandidate> hubMusicSearchResults = <HubMusicSearchCandidate>[];
  List<MusicPlaylistSummaryView> hubNeteasePlaylists = <MusicPlaylistSummaryView>[];
  Map<String, HubMusicLyricsView> hubLyricsByItem = <String, HubMusicLyricsView>{};
  int hubOpenNoteCalls = 0;
  int hubRevealPlotCalls = 0;
  int hubResynthesizePlotCalls = 0;
  int hubDeletePlotCalls = 0;
  int hubPlayMusicCalls = 0;
  String? lastPlayedHubItemId;
  String? lastPlayedHubTrackId;

  @override
  Future<List<HubItemSummary>> listHubItems(
    ConnectionProfile profile, {
    String kind = 'screen',
    String? status,
    String? actor,
    String? query,
    int? limit,
  }) async {
    final matched = hubItems.where((e) {
      if (kind != 'all' && e.item.kind != kind) return false;
      if (status != null &&
          e.userParticipant?.status != status &&
          e.residentParticipant?.status != status) {
        return false;
      }
      return true;
    });
    if (limit != null && limit > 0) {
      return matched.take(limit).toList(growable: false);
    }
    return matched.toList(growable: false);
  }

  @override
  Future<HubItemSummary> createHubItem(
    ConnectionProfile profile, {
    String kind = 'screen',
    required String title,
    String? status,
    int? tmdbId,
    String? mediaType,
    String? musicType,
    String? neteaseId,
    bool isCustomPlaylist = false,
    String? creator,
    int? year,
    String? overview,
    List<String>? tags,
    String? isbn,
    String? publisher,
    String? albumName,
    int? durationSec,
    String? coverUrl,
    List<HubMusicTrackEntry>? tracks,
    bool autoEnrich = true,
  }) async {
    final id = 'hub_${hubItems.length + 1}';
    final summary = HubItemSummary(
      item: HubItemRecord(
        id: id,
        kind: kind,
        title: title,
        creator: creator,
        year: year,
        overview: overview,
        tags: tags ?? const <String>[],
        bookIsbn: isbn,
        bookPublisher: publisher,
        musicType: musicType,
        neteaseId: neteaseId,
        isCustomPlaylist: isCustomPlaylist,
        albumName: albumName,
        durationSec: durationSec,
        tracks: tracks ?? const <HubMusicTrackEntry>[],
      ),
      userParticipant: status != null
          ? HubParticipantRecord(itemId: id, actor: 'user', status: status)
          : null,
    );
    hubItems.insert(0, summary);
    hubDetails[id] = HubItemDetail(
      item: summary.item,
      userParticipant: summary.userParticipant,
    );
    return summary;
  }

  @override
  Future<HubItemDetail> getHubItemDetail(ConnectionProfile profile, String itemId) async {
    return hubDetails[itemId] ??
        HubItemDetail(item: HubItemRecord(id: itemId, kind: 'screen', title: '测试剧'));
  }

  final List<({String itemId, Map<String, Object?> patch})> patchedHubItems =
      <({String itemId, Map<String, Object?> patch})>[];

  @override
  Future<HubItemRecord> patchHubItem(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  ) async {
    patchedHubItems.add((itemId: itemId, patch: Map<String, Object?>.from(patch)));
    final existing = hubDetails[itemId]?.item ??
        HubItemRecord(id: itemId, kind: 'screen', title: '测试剧');
    return existing;
  }

  @override
  Future<void> deleteHubItem(ConnectionProfile profile, String itemId) async {
    hubItems.removeWhere((e) => e.item.id == itemId);
    hubDetails.remove(itemId);
  }

  HubMergeResult? fakeHubMergeResult;
  final List<Map<String, Object?>> mergeHubCalls = <Map<String, Object?>>[];

  @override
  Future<HubMergeResult> mergeHubItems(
    ConnectionProfile profile,
    String targetItemId, {
    required String sourceItemId,
    bool? preferSourceWatchSource,
  }) async {
    mergeHubCalls.add(<String, Object?>{
      'targetItemId': targetItemId,
      'sourceItemId': sourceItemId,
      'preferSourceWatchSource': preferSourceWatchSource,
    });
    hubItems.removeWhere((e) => e.item.id == sourceItemId);
    hubDetails.remove(sourceItemId);
    if (fakeHubMergeResult != null) return fakeHubMergeResult!;
    final detail = hubDetails[targetItemId];
    if (detail == null) {
      throw const ApiException(
        statusCode: 404,
        code: 'ITEM_NOT_FOUND',
        message: '找不到目标作品',
      );
    }
    return HubMergeResult(detail: detail, mergedFromId: sourceItemId);
  }

  @override
  Future<HubItemRecord?> enrichHubItem(
    ConnectionProfile profile,
    String itemId, {
    int? tmdbId,
    String? mediaType,
  }) async {
    return hubDetails[itemId]?.item;
  }

  @override
  Future<List<TmdbSearchCandidate>> searchHubTmdb(
    ConnectionProfile profile,
    String query,
  ) async {
    return const <TmdbSearchCandidate>[];
  }

  @override
  Future<List<HubMusicSearchCandidate>> searchHubMusic(
    ConnectionProfile profile,
    String query, {
    String type = 'track',
    int limit = 15,
  }) async {
    return hubMusicSearchResults
        .where((c) => c.musicType == type)
        .toList(growable: false);
  }

  @override
  Future<List<MusicPlaylistSummaryView>> listHubNeteasePlaylists(
    ConnectionProfile profile,
  ) async {
    return List<MusicPlaylistSummaryView>.from(hubNeteasePlaylists);
  }

  @override
  Future<MusicPlaybackStateView> playHubMusicItem(
    ConnectionProfile profile,
    String itemId, {
    String? trackId,
  }) async {
    hubPlayMusicCalls += 1;
    lastPlayedHubItemId = itemId;
    lastPlayedHubTrackId = trackId;
    final detail = hubDetails[itemId];
    final rawTrackId = trackId ?? detail?.item.neteaseId ?? '186016';
    final track = MusicTrackView(
      id: 'netease:$rawTrackId',
      source: 'netease',
      externalId: rawTrackId,
      title: detail?.item.title ?? '测试曲目',
      artist: detail?.item.creator ?? '测试歌手',
      streamUrl: 'https://m8.music.126.net/test.mp3',
    );
    return MusicPlaybackStateView(
      soundTrackMode: 'music',
      isPlaying: true,
      currentTrack: track,
      queue: <MusicTrackView>[track],
      emitter: 'client',
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
  }

  @override
  Future<HubMusicLyricsView> getHubMusicLyrics(
    ConnectionProfile profile,
    String itemId,
  ) async {
    return hubLyricsByItem[itemId] ??
        HubMusicLyricsView(itemId: itemId, neteaseId: '186016');
  }

  @override
  Future<HubItemRecord> addHubPlaylistTrack(
    ConnectionProfile profile,
    String itemId, {
    required String neteaseId,
    String? title,
    String? artist,
    String? album,
    int? durationSec,
    String? coverUrl,
  }) async {
    final prev = hubDetails[itemId]!;
    final nextTracks = <HubMusicTrackEntry>[
      ...prev.item.tracks,
      HubMusicTrackEntry(
        id: 'netease:$neteaseId',
        neteaseId: neteaseId,
        title: title ?? '曲目 $neteaseId',
        artist: artist ?? '未知歌手',
        album: album,
        durationSec: durationSec,
        addedBy: 'user',
      ),
    ];
    final nextItem = HubItemRecord(
      id: prev.item.id,
      kind: prev.item.kind,
      title: prev.item.title,
      creator: prev.item.creator,
      overview: prev.item.overview,
      musicType: prev.item.musicType,
      isCustomPlaylist: prev.item.isCustomPlaylist,
      trackCount: nextTracks.length,
      tracks: nextTracks,
    );
    hubDetails[itemId] = HubItemDetail(
      item: nextItem,
      userParticipant: prev.userParticipant,
      residentParticipant: prev.residentParticipant,
      notes: prev.notes,
      plots: prev.plots,
    );
    return nextItem;
  }

  @override
  Future<HubItemRecord> removeHubPlaylistTrack(
    ConnectionProfile profile,
    String itemId,
    String trackId,
  ) async {
    final prev = hubDetails[itemId]!;
    final nextTracks = prev.item.tracks
        .where((t) => t.neteaseId != trackId)
        .toList(growable: false);
    final nextItem = HubItemRecord(
      id: prev.item.id,
      kind: prev.item.kind,
      title: prev.item.title,
      creator: prev.item.creator,
      overview: prev.item.overview,
      musicType: prev.item.musicType,
      isCustomPlaylist: prev.item.isCustomPlaylist,
      trackCount: nextTracks.length,
      tracks: nextTracks,
    );
    hubDetails[itemId] = HubItemDetail(
      item: nextItem,
      userParticipant: prev.userParticipant,
      residentParticipant: prev.residentParticipant,
      notes: prev.notes,
      plots: prev.plots,
    );
    return nextItem;
  }

  @override
  Future<bool> getHubTmdbKeyConfigured(ConnectionProfile profile) async {
    return hubTmdbKeyConfigured;
  }

  @override
  Future<bool> setHubTmdbKey(ConnectionProfile profile, String? key) async {
    hubTmdbKeyConfigured = key != null && key.trim().isNotEmpty;
    return hubTmdbKeyConfigured;
  }

  HubOpenListConfig fakeOpenListConfig = const HubOpenListConfig();
  HubOpenListBrowseResult fakeOpenListBrowse = const HubOpenListBrowseResult(
    path: '/',
    rootPath: '/',
  );
  HubOpenListPlayback? fakeOpenListPlayback;
  int openListImportCalls = 0;
  HubOpenListImportResult? fakeOpenListImportResult;
  bool? lastRecordLastFileArg;
  Object? fakeOpenListConfigError;

  @override
  Future<HubOpenListConfig> getHubOpenListConfig(ConnectionProfile profile) async {
    if (fakeOpenListConfigError != null) throw fakeOpenListConfigError!;
    return fakeOpenListConfig;
  }

  @override
  Future<HubOpenListConfig> updateHubOpenListConfig(
    ConnectionProfile profile,
    Map<String, Object?> patch,
  ) async {
    fakeOpenListConfig = HubOpenListConfig(
      enabled: patch['enabled'] is bool ? patch['enabled'] as bool : fakeOpenListConfig.enabled,
      baseUrl: patch['baseUrl'] is String ? patch['baseUrl'] as String : fakeOpenListConfig.baseUrl,
      rootPath: patch['rootPath'] is String ? patch['rootPath'] as String : fakeOpenListConfig.rootPath,
      authMode: patch['authMode'] is String ? patch['authMode'] as String : fakeOpenListConfig.authMode,
      username: patch['username'] is String ? patch['username'] as String : fakeOpenListConfig.username,
      timeoutMs: patch['timeoutMs'] is int ? patch['timeoutMs'] as int : fakeOpenListConfig.timeoutMs,
      tokenConfigured: patch.containsKey('token')
          ? (patch['token'] is String && (patch['token'] as String).trim().isNotEmpty)
          : fakeOpenListConfig.tokenConfigured,
      passwordConfigured: patch.containsKey('password')
          ? (patch['password'] is String && (patch['password'] as String).isNotEmpty)
          : fakeOpenListConfig.passwordConfigured,
    );
    return fakeOpenListConfig;
  }

  @override
  Future<HubOpenListTestResult> testHubOpenListConnection(
    ConnectionProfile profile, {
    Map<String, Object?>? draft,
  }) async {
    return HubOpenListTestResult(
      ok: true,
      rootPath: (draft?['rootPath'] as String?) ?? fakeOpenListConfig.rootPath,
      userBasePath: '/',
      itemCount: fakeOpenListBrowse.entries.length,
    );
  }

  @override
  Future<HubOpenListBrowseResult> browseHubOpenList(
    ConnectionProfile profile, {
    String? path,
    bool refresh = false,
  }) async {
    return fakeOpenListBrowse;
  }

  final List<Map<String, Object?>> openListImportPayloads = <Map<String, Object?>>[];
  HubOpenListImportResult Function(Map<String, Object?> payload)? onOpenListImport;

  @override
  Future<HubOpenListImportResult> importFromHubOpenList(
    ConnectionProfile profile,
    Map<String, Object?> payload,
  ) async {
    openListImportCalls += 1;
    openListImportPayloads.add(Map<String, Object?>.from(payload));
    if (onOpenListImport != null) return onOpenListImport!(payload);
    return fakeOpenListImportResult ?? const HubOpenListImportResult();
  }

  @override
  Future<HubOpenListPlayback> resolveHubOpenListPlayback(
    ConnectionProfile profile, {
    String? itemId,
    String? path,
    bool? isDir,
    String? episodePath,
    int? season,
    int? episode,
    bool? recordLastFile,
  }) async {
    lastRecordLastFileArg = recordLastFile;
    return fakeOpenListPlayback ??
        HubOpenListPlayback(
          filePath: episodePath ?? path ?? '/movies/demo.mkv',
          fileName: 'demo.mkv',
          playUrl: 'http://127.0.0.1:5244/d/movies/demo.mkv?sign=fake',
          iinaUrl: 'iina://weblink?url=http%3A%2F%2F127.0.0.1%3A5244%2Fd%2Fmovies%2Fdemo.mkv%3Fsign%3Dfake',
          itemId: itemId,
          title: 'Demo',
        );
  }

  @override
  Future<HubParticipantRecord> updateHubUserParticipant(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  ) async {
    return HubParticipantRecord(
      itemId: itemId,
      actor: 'user',
      status: (patch['status'] ?? 'doing').toString(),
      progressLabel: patch['progressLabel'] as String?,
      stance: patch['stance'] as String?,
      impression: patch['impression'] as String?,
    );
  }

  @override
  Future<HubNoteView> addHubNote(
    ConnectionProfile profile,
    String itemId, {
    required String body,
    String noteType = 'note',
    String? quoteText,
    int? season,
    int? episode,
    int? chapter,
    int? para,
    String? anchorLabel,
    bool? spoilerGuard,
    String? replyToNoteId,
  }) async {
    final note = HubNoteView(
      id: 'note_${DateTime.now().microsecondsSinceEpoch}',
      itemId: itemId,
      actor: 'user',
      noteType: noteType,
      anchorOrder: chapter != null ? encodeBookProgress(chapter, para ?? 0) : 0,
      body: body,
      quoteText: quoteText,
      anchorLabel: anchorLabel ??
          (chapter != null
              ? (para != null ? '第 $chapter 章 · 第 ${para + 1} 段' : '第 $chapter 章')
              : null),
      spoilerGuard: spoilerGuard ?? true,
      replyToNoteId: replyToNoteId,
    );
    final detail = hubDetails[itemId];
    if (detail != null) {
      hubDetails[itemId] = HubItemDetail(
        item: detail.item,
        userParticipant: detail.userParticipant,
        residentParticipant: detail.residentParticipant,
        notes: <HubNoteView>[...detail.notes, note],
        plots: detail.plots,
      );
    }
    return note;
  }

  @override
  Future<HubNoteView> updateHubNote(
    ConnectionProfile profile,
    String itemId,
    String noteId,
    Map<String, Object?> patch,
  ) async {
    return HubNoteView(
      id: noteId,
      itemId: itemId,
      actor: 'user',
      noteType: 'note',
      body: (patch['body'] ?? '').toString(),
    );
  }

  @override
  Future<void> deleteHubNote(ConnectionProfile profile, String itemId, String noteId) async {}

  @override
  Future<HubNoteView> openHubNote(ConnectionProfile profile, String itemId, String noteId) async {
    hubOpenNoteCalls += 1;
    final chapters = hubBookChapters[itemId];
    if (chapters != null) {
      chapters.updateAll((_, ch) {
        final nextNotes = ch.notes.map((n) {
          if (n.id != noteId) return n;
          return HubNoteView(
            id: n.id,
            itemId: n.itemId,
            actor: n.actor,
            noteType: n.noteType,
            anchorOrder: n.anchorOrder,
            anchorLabel: n.anchorLabel,
            spoilerGuard: n.spoilerGuard,
            locked: false,
            quoteText: n.quoteText,
            body: '拆阅后的剧透批注正文',
            openedByOtherAt: 1796000000000,
          );
        }).toList(growable: false);
        return HubBookChapterDetail(
          itemId: ch.itemId,
          chapterIndex: ch.chapterIndex,
          totalChapters: ch.totalChapters,
          title: ch.title,
          paragraphs: ch.paragraphs,
          notes: nextNotes,
          footnotes: ch.footnotes,
        );
      });
    }
    final detail = hubDetails[itemId];
    if (detail != null) {
      final updatedNotes = detail.notes.map((n) {
        if (n.id != noteId) return n;
        return HubNoteView(
          id: n.id,
          itemId: n.itemId,
          actor: n.actor,
          noteType: n.noteType,
          anchorOrder: n.anchorOrder,
          anchorLabel: n.anchorLabel,
          spoilerGuard: n.spoilerGuard,
          locked: false,
          body: '拆阅后的剧透批注正文',
          openedByOtherAt: 1796000000000,
        );
      }).toList(growable: false);
      hubDetails[itemId] = HubItemDetail(
        item: detail.item,
        userParticipant: detail.userParticipant,
        residentParticipant: detail.residentParticipant,
        notes: updatedNotes,
        plots: detail.plots,
      );
      return updatedNotes.firstWhere((n) => n.id == noteId);
    }
    return HubNoteView(
      id: noteId,
      itemId: itemId,
      actor: 'resident',
      noteType: 'note',
      locked: false,
      body: '拆阅后的剧透批注正文',
    );
  }

  @override
  Future<HubPlotEntryView> revealHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    hubRevealPlotCalls += 1;
    return HubPlotEntryView(
      id: plotId,
      itemId: itemId,
      anchorOrder: 1030000,
      anchorLabel: 'S1E03',
      source: 'cinema_digest',
      locked: false,
      body: '提前展开的 S1E03 客观剧情梗概。',
    );
  }

  @override
  Future<HubPlotEntryView> resynthesizeHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    hubResynthesizePlotCalls += 1;
    final detail = hubDetails[itemId];
    if (detail != null) {
      final updatedPlots = detail.plots.map((p) {
        if (p.id != plotId) return p;
        return HubPlotEntryView(
          id: p.id,
          itemId: p.itemId,
          anchorOrder: p.anchorOrder,
          anchorLabel: p.anchorLabel,
          source: 'cinema_digest',
          activitySessionId: p.activitySessionId,
          locked: p.locked,
          body: p.locked ? null : '重新总结后的简洁剧情梗概。',
          createdAt: p.createdAt,
        );
      }).toList(growable: false);
      hubDetails[itemId] = HubItemDetail(
        item: detail.item,
        userParticipant: detail.userParticipant,
        residentParticipant: detail.residentParticipant,
        notes: detail.notes,
        plots: updatedPlots,
      );
      return updatedPlots.firstWhere((p) => p.id == plotId);
    }
    return HubPlotEntryView(
      id: plotId,
      itemId: itemId,
      anchorOrder: 1010000,
      anchorLabel: 'S1E01',
      source: 'cinema_digest',
      activitySessionId: 'sess_1',
      locked: false,
      body: '重新总结后的简洁剧情梗概。',
    );
  }

  @override
  Future<void> deleteHubPlot(
    ConnectionProfile profile,
    String itemId,
    String plotId,
  ) async {
    hubDeletePlotCalls += 1;
    final detail = hubDetails[itemId];
    if (detail != null) {
      hubDetails[itemId] = HubItemDetail(
        item: detail.item,
        userParticipant: detail.userParticipant,
        residentParticipant: detail.residentParticipant,
        notes: detail.notes,
        plots: detail.plots.where((p) => p.id != plotId).toList(growable: false),
      );
    }
  }

  final Map<String, HubBookTocView> hubBookTocs = <String, HubBookTocView>{};
  final Map<String, Map<int, HubBookChapterDetail>> hubBookChapters =
      <String, Map<int, HubBookChapterDetail>>{};
  int readingStartCalls = 0;
  int readingViewportCalls = 0;
  int readingEndCalls = 0;

  @override
  Future<HubItemSummary> importHubBook(
    ConnectionProfile profile, {
    List<int>? bytes,
    String? filename,
    String? localFilePath,
    String? itemId,
    String? title,
    String? creator,
    String? status,
  }) async {
    final id = itemId ?? 'book_${hubItems.length + 1}';
    final strippedFilename = (filename ?? '')
        .replaceFirst(RegExp(r'\.(epub|txt|md)$', caseSensitive: false), '')
        .trim();
    final resolvedTitle = (title != null && title.trim().isNotEmpty)
        ? title.trim()
        : (strippedFilename.isNotEmpty ? strippedFilename : '导入的电子书');
    final rec = HubItemRecord(
      id: id,
      kind: 'book',
      title: resolvedTitle,
      creator: creator,
      bookFormat: (filename ?? localFilePath ?? '').toLowerCase().endsWith('.txt') ? 'txt' : 'epub',
      bookHasContent: true,
      chapterCount: 2,
      bookTotalChars: 320,
      bookFileName: filename ?? 'book.epub',
    );
    final summary = HubItemSummary(
      item: rec,
      userParticipant: HubParticipantRecord(
        itemId: id,
        actor: 'user',
        status: status ?? 'want',
      ),
    );
    hubItems.removeWhere((e) => e.item.id == id);
    hubItems.insert(0, summary);
    hubDetails[id] = HubItemDetail(
      item: rec,
      userParticipant: summary.userParticipant,
    );
    hubBookTocs[id] = HubBookTocView(
      itemId: id,
      title: resolvedTitle,
      format: rec.bookFormat,
      hasContent: true,
      chapterCount: 2,
      totalChars: 320,
      chapters: const <HubBookChapterSummary>[
        HubBookChapterSummary(chapterIndex: 1, title: '第一章 启程', charCount: 160, paraCount: 2),
        HubBookChapterSummary(chapterIndex: 2, title: '第二章 灯塔', charCount: 160, paraCount: 2),
      ],
    );
    hubBookChapters[id] = <int, HubBookChapterDetail>{
      1: HubBookChapterDetail(
        itemId: id,
        chapterIndex: 1,
        title: '第一章 启程',
        charCount: 160,
        paraCount: 2,
        totalChapters: 2,
        paragraphs: const <String>[
          '窗外的雨敲在老旧舷窗上，像一封迟到十年的信。',
          '她把保温杯搁在控制台边上，盯着绿色的航线光点发呆。',
        ],
      ),
      2: HubBookChapterDetail(
        itemId: id,
        chapterIndex: 2,
        title: '第二章 灯塔',
        charCount: 160,
        paraCount: 2,
        totalChapters: 2,
        paragraphs: const <String>[
          '跃迁结束后，整片星区安静得能听见冷却泵的低鸣。',
          '灯塔守望员在日志最后一页写下了真相。',
        ],
      ),
    };
    return summary;
  }

  @override
  Future<HubItemRecord> uploadHubItemCover(
    ConnectionProfile profile,
    String itemId, {
    required List<int> bytes,
    required String filename,
    required String mimeType,
  }) async {
    final existing = hubDetails[itemId]?.item;
    return existing ??
        HubItemRecord(id: itemId, kind: 'book', title: '封面测试书籍', coverUrl: '/api/v1/media/fake');
  }

  @override
  Future<HubBookTocView> getHubBookToc(ConnectionProfile profile, String itemId) async {
    return hubBookTocs[itemId] ??
        HubBookTocView(itemId: itemId, title: hubDetails[itemId]?.item.title ?? '书');
  }

  @override
  Future<HubBookChapterDetail> getHubBookChapter(
    ConnectionProfile profile,
    String itemId,
    int chapterIndex,
  ) async {
    final ch = hubBookChapters[itemId]?[chapterIndex];
    if (ch != null) return ch;
    return HubBookChapterDetail(
      itemId: itemId,
      chapterIndex: chapterIndex,
      title: '第 $chapterIndex 章',
      totalChapters: 1,
      paragraphs: const <String>['测试段落内容。'],
    );
  }

  @override
  Future<HubBookSearchResult> searchHubBook(
    ConnectionProfile profile,
    String itemId,
    String query, {
    int limit = 50,
  }) async {
    final trimmed = query.trim();
    if (trimmed.isEmpty) {
      return HubBookSearchResult(itemId: itemId, query: '');
    }
    if (trimmed.length > 200) {
      throw const ApiException(
        statusCode: 400,
        code: 'INVALID_QUERY',
        message: '搜索关键词最多 200 个字符',
      );
    }
    final matchRe = RegExp(RegExp.escape(trimmed), caseSensitive: false, unicode: true);
    bool isLowSurrogate(int code) => code >= 0xdc00 && code <= 0xdfff;
    final chaptersMap = hubBookChapters[itemId] ?? const <int, HubBookChapterDetail>{};
    final sortedKeys = chaptersMap.keys.toList()..sort();
    final hits = <HubBookSearchHit>[];
    var totalMatches = 0;
    for (final chIdx in sortedKeys) {
      final ch = chaptersMap[chIdx]!;
      for (var p = 0; p < ch.paragraphs.length; p++) {
        final raw = ch.paragraphs[p];
        if (parseBookImageToken(raw) != null) continue;
        final normalized = raw.replaceAll(RegExp(r'\s*[\r\n]+\s*'), ' ').trim();
        for (final match in matchRe.allMatches(normalized)) {
          final matchText = match.group(0) ?? '';
          if (matchText.isEmpty) continue;
          totalMatches += 1;
          if (hits.length < limit) {
            final idx = match.start;
            var start = (idx - 24).clamp(0, normalized.length);
            var end = (idx + matchText.length + 48).clamp(0, normalized.length);
            if (start > 0 && isLowSurrogate(normalized.codeUnitAt(start))) {
              start -= 1;
            }
            if (end < normalized.length && isLowSurrogate(normalized.codeUnitAt(end))) {
              end += 1;
            }
            final prefix = start > 0 ? '…' : '';
            final suffix = end < normalized.length ? '…' : '';
            final snippet = '$prefix${normalized.substring(start, end)}$suffix';
            final matchStart = (idx - start) + prefix.length;
            hits.add(
              HubBookSearchHit(
                chapterIndex: ch.chapterIndex,
                chapterTitle: ch.title,
                paraIndex: p,
                snippet: snippet,
                matchStart: matchStart,
                matchLength: matchText.length,
              ),
            );
          }
        }
      }
    }
    return HubBookSearchResult(
      itemId: itemId,
      query: trimmed,
      totalMatches: totalMatches,
      truncated: totalMatches > hits.length,
      hits: hits,
    );
  }

  @override
  Future<HubBookTocView> reindexHubBook(ConnectionProfile profile, String itemId) async {
    return getHubBookToc(profile, itemId);
  }

  @override
  Future<ActivitySessionView> startReadingActivity(
    ConnectionProfile profile, {
    required String itemId,
    int? chapterIndex,
    int? paraIndex,
  }) async {
    readingStartCalls += 1;
    final title = hubDetails[itemId]?.item.title ?? '共读书籍';
    final session = ActivitySessionView(
      id: 'read_sess_1',
      slug: 'reading',
      title: title,
      topicHint: '共读《$title》',
      status: 'active',
      startedAt: DateTime.now().millisecondsSinceEpoch,
      lastHeartbeatAt: DateTime.now().millisecondsSinceEpoch,
      metadata: <String, Object?>{
        'itemId': itemId,
        'chapterIndex': chapterIndex ?? 1,
        'paraIndex': paraIndex ?? 0,
        'chapterTitle': '第 ${chapterIndex ?? 1} 章',
        'progressLabel': '第 ${chapterIndex ?? 1} 章',
      },
    );
    activeActivity = session;
    return session;
  }

  @override
  Future<ActivitySessionView> updateReadingViewport(
    ConnectionProfile profile, {
    required String itemId,
    required int chapterIndex,
    required int paraIndex,
    bool syncProgress = true,
  }) async {
    readingViewportCalls += 1;
    final prev = activeActivity;
    final session = ActivitySessionView(
      id: prev?.id ?? 'read_sess_1',
      slug: 'reading',
      title: prev?.title ?? (hubDetails[itemId]?.item.title ?? '共读书籍'),
      topicHint: prev?.topicHint ?? '共读',
      status: 'active',
      startedAt: prev?.startedAt ?? DateTime.now().millisecondsSinceEpoch,
      lastHeartbeatAt: DateTime.now().millisecondsSinceEpoch,
      metadata: <String, Object?>{
        'itemId': itemId,
        'chapterIndex': chapterIndex,
        'paraIndex': paraIndex,
        'chapterTitle': '第 $chapterIndex 章',
        'progressLabel': '第 $chapterIndex 章',
      },
    );
    activeActivity = session;
    return session;
  }

  @override
  Future<void> endReadingActivity(ConnectionProfile profile) async {
    readingEndCalls += 1;
    if (activeActivity?.slug == 'reading') {
      activeActivity = null;
    }
  }

  // ==================== Spec 09 Fake Space ====================

  DeskOverview deskOverview = const DeskOverview();
  final Map<String, DeskNoteDetail> deskDetails = <String, DeskNoteDetail>{};
  List<UserDrawerNoteSummary> myDrawerNotes = <UserDrawerNoteSummary>[];
  final Map<String, UserDrawerNoteDetail> myDrawerDetails = <String, UserDrawerNoteDetail>{};
  List<UserCollectionItem> myCollections = <UserCollectionItem>[];
  List<ResidentDrawerEntrySummary> residentDrawerEntries = <ResidentDrawerEntrySummary>[];
  DrawerRequestsBundle drawerRequests = const DrawerRequestsBundle();
  final List<Map<String, Object?>> drawerDecisionCalls = <Map<String, Object?>>[];
  final List<String> residentRequestTargets = <String>[];

  SpaceUnseenSummary spaceUnseen = const SpaceUnseenSummary();
  final List<({String path, bool markSeen})> deskFileReadCalls =
      <({String path, bool markSeen})>[];

  @override
  Future<SpaceUnseenSummary> getSpaceUnseen(ConnectionProfile profile) async =>
      spaceUnseen;

  @override
  Future<DeskOverview> getDeskOverview(
    ConnectionProfile profile, {
    int doorLimit = 30,
  }) async =>
      deskOverview;

  @override
  Future<DeskNoteDetail> getDeskFile(
    ConnectionProfile profile,
    String path, {
    bool markSeen = true,
  }) async {
    deskFileReadCalls.add((path: path, markSeen: markSeen));
    if (markSeen) {
      final remaining = spaceUnseen.deskPaths
          .where((p) => p != path)
          .toList(growable: false);
      spaceUnseen = SpaceUnseenSummary(
        deskCount: remaining.length,
        hubCount: spaceUnseen.hubCount,
        deskPaths: remaining,
        hubItemIds: spaceUnseen.hubItemIds,
      );
    }
    final existing = deskDetails[path];
    if (existing != null) return existing;
    return DeskNoteDetail(
      path: path,
      title: path,
      kind: 'note',
      author: 'resident',
      pinned: false,
      excerpt: '',
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      content: '测试书桌正文',
      raw: '测试书桌正文',
    );
  }

  final Map<String, List<int>> deskRawBytes = <String, List<int>>{};

  @override
  Future<List<int>> getDeskRawBytes(
    ConnectionProfile profile,
    String path,
  ) async {
    return deskRawBytes[path] ?? const <int>[];
  }

  final Map<String, String> sealedDeskBodies = <String, String>{};
  final Map<String, String> sealedDrawerBodies = <String, String>{};
  int unsealDeskCalls = 0;
  int unsealDrawerCalls = 0;
  bool failNextUnsealDesk = false;

  @override
  Future<DeskNoteDetail> createDeskNote(
    ConnectionProfile profile, {
    String? title,
    String kind = 'note',
    required String content,
    bool pinned = false,
    List<String> images = const <String>[],
    String? unlockAt,
    String? folder,
  }) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final cleanFolder = folder == null
        ? ''
        : folder
            .trim()
            .replaceAll(RegExp(r'^/+|/+$'), '');
    final path = cleanFolder.isEmpty ? 'note-$now.md' : '$cleanFolder/note-$now.md';
    final hasCapsule = unlockAt != null && unlockAt.trim().isNotEmpty;
    final capsuleState = hasCapsule ? 'sealed' : 'none';
    if (hasCapsule) sealedDeskBodies[path] = content;
    final detail = DeskNoteDetail(
      path: path,
      title: title ?? '新便签',
      kind: kind,
      author: 'user',
      contributors: const <String>['user'],
      coauthored: false,
      canUserMoveToDrawer: true,
      pinned: pinned,
      excerpt: hasCapsule ? '' : content,
      images: hasCapsule ? const <String>[] : images,
      unlockAt: hasCapsule ? unlockAt.trim() : null,
      capsuleState: capsuleState,
      createdAt: now,
      updatedAt: now,
      content: hasCapsule ? '' : content,
      raw: hasCapsule ? '' : content,
    );
    deskDetails[path] = detail;
    deskOverview = DeskOverview(
      items: <DeskNoteSummary>[detail, ...deskOverview.items],
      files: deskOverview.files,
      doorNotes: deskOverview.doorNotes,
    );
    return detail;
  }

  @override
  Future<DeskNoteDetail> updateDeskFile(
    ConnectionProfile profile, {
    required String path,
    String? title,
    String? content,
    String? kind,
    bool? pinned,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final prev = await getDeskFile(profile, path);
    final nextUnlock = clearUnlockAt ? null : (unlockAt ?? prev.unlockAt);
    final updated = DeskNoteDetail(
      path: path,
      title: title ?? prev.title,
      kind: kind ?? prev.kind,
      author: prev.author,
      contributors: prev.contributors,
      coauthored: prev.coauthored,
      canUserMoveToDrawer: prev.canUserMoveToDrawer,
      pinned: pinned ?? prev.pinned,
      excerpt: content ?? prev.excerpt,
      images: images ?? prev.images,
      unlockAt: nextUnlock,
      unsealedAt: clearUnlockAt ? null : prev.unsealedAt,
      capsuleState: nextUnlock == null ? 'none' : prev.capsuleState,
      createdAt: prev.createdAt,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
      content: content ?? prev.content,
      raw: content ?? prev.raw,
    );
    deskDetails[path] = updated;
    return updated;
  }

  @override
  Future<DeskNoteDetail> unsealDeskNote(ConnectionProfile profile, String path) async {
    unsealDeskCalls += 1;
    if (failNextUnsealDesk) {
      failNextUnsealDesk = false;
      throw const ApiException(statusCode: 500, code: 'TIMEOUT', message: '模拟网络超时');
    }
    final prev = await getDeskFile(profile, path);
    final body = sealedDeskBodies[path] ?? (prev.content.isNotEmpty ? prev.content : '拆封后的书桌秘密正文');
    final unsealed = DeskNoteDetail(
      path: prev.path,
      title: prev.title,
      kind: prev.kind,
      author: prev.author,
      contributors: prev.contributors,
      coauthored: prev.coauthored,
      canUserMoveToDrawer: prev.canUserMoveToDrawer,
      pinned: prev.pinned,
      excerpt: body,
      images: prev.images,
      unlockAt: prev.unlockAt,
      unsealedAt: '2026-12-09T12:00:00Z',
      capsuleState: 'unsealed',
      createdAt: prev.createdAt,
      updatedAt: prev.updatedAt,
      content: body,
      raw: body,
    );
    deskDetails[path] = unsealed;
    deskOverview = DeskOverview(
      items: deskOverview.items.map((i) => i.path == path ? unsealed : i).toList(growable: false),
      files: deskOverview.files,
      doorNotes: deskOverview.doorNotes,
    );
    return unsealed;
  }

  @override
  Future<void> deleteDeskFile(ConnectionProfile profile, String path) async {
    deskDetails.remove(path);
    deskOverview = DeskOverview(
      items: deskOverview.items.where((i) => i.path != path).toList(growable: false),
      files: deskOverview.files,
      doorNotes: deskOverview.doorNotes,
    );
  }

  @override
  Future<UserDrawerNoteDetail> moveDeskToUserDrawer(
    ConnectionProfile profile,
    String path,
  ) async {
    final prev = await getDeskFile(profile, path);
    await deleteDeskFile(profile, path);
    return createMyDrawerNote(profile, title: prev.title, kind: prev.kind, content: prev.content);
  }

  @override
  Future<List<UserDrawerNoteSummary>> listMyDrawerNotes(
    ConnectionProfile profile, {
    String? kind,
    String? query,
  }) async =>
      myDrawerNotes;

  @override
  Future<UserDrawerNoteDetail> getMyDrawerNote(ConnectionProfile profile, String id) async {
    final existing = myDrawerDetails[id];
    if (existing != null) return existing;
    return UserDrawerNoteDetail(
      id: id,
      title: '抽屉笔记',
      kind: 'note',
      visibleTitle: false,
      excerpt: '',
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      content: '正文',
      raw: '正文',
    );
  }

  @override
  Future<UserDrawerNoteDetail> createMyDrawerNote(
    ConnectionProfile profile, {
    String? title,
    String kind = 'note',
    required String content,
    bool visibleTitle = false,
    List<String> images = const <String>[],
    String? unlockAt,
  }) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final id = 'un_$now';
    final hasCapsule = unlockAt != null && unlockAt.trim().isNotEmpty;
    if (hasCapsule) sealedDrawerBodies[id] = content;
    final detail = UserDrawerNoteDetail(
      id: id,
      title: title ?? '随手记',
      kind: kind,
      visibleTitle: visibleTitle,
      excerpt: hasCapsule ? '' : content,
      images: hasCapsule ? const <String>[] : images,
      unlockAt: hasCapsule ? unlockAt.trim() : null,
      capsuleState: hasCapsule ? 'sealed' : 'none',
      createdAt: now,
      updatedAt: now,
      content: hasCapsule ? '' : content,
      raw: hasCapsule ? '' : content,
    );
    myDrawerDetails[id] = detail;
    myDrawerNotes = <UserDrawerNoteSummary>[detail, ...myDrawerNotes];
    return detail;
  }

  @override
  Future<UserDrawerNoteDetail> updateMyDrawerNote(
    ConnectionProfile profile,
    String id, {
    String? title,
    String? content,
    String? kind,
    bool? visibleTitle,
    List<String>? images,
    String? unlockAt,
    bool clearUnlockAt = false,
  }) async {
    final prev = await getMyDrawerNote(profile, id);
    final nextUnlock = clearUnlockAt ? null : (unlockAt ?? prev.unlockAt);
    final updated = UserDrawerNoteDetail(
      id: id,
      title: title ?? prev.title,
      kind: kind ?? prev.kind,
      visibleTitle: visibleTitle ?? prev.visibleTitle,
      excerpt: content ?? prev.excerpt,
      images: images ?? prev.images,
      unlockAt: nextUnlock,
      unsealedAt: clearUnlockAt ? null : prev.unsealedAt,
      capsuleState: nextUnlock == null ? 'none' : prev.capsuleState,
      createdAt: prev.createdAt,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
      content: content ?? prev.content,
      raw: content ?? prev.raw,
    );
    myDrawerDetails[id] = updated;
    return updated;
  }

  @override
  Future<UserDrawerNoteDetail> unsealMyDrawerNote(ConnectionProfile profile, String id) async {
    unsealDrawerCalls += 1;
    final prev = await getMyDrawerNote(profile, id);
    final body = sealedDrawerBodies[id] ?? (prev.content.isNotEmpty ? prev.content : '拆封后的抽屉秘密正文');
    final unsealed = UserDrawerNoteDetail(
      id: prev.id,
      title: prev.title,
      kind: prev.kind,
      visibleTitle: prev.visibleTitle,
      excerpt: body,
      images: prev.images,
      unlockAt: prev.unlockAt,
      unsealedAt: '2026-12-09T12:00:00Z',
      capsuleState: 'unsealed',
      createdAt: prev.createdAt,
      updatedAt: prev.updatedAt,
      content: body,
      raw: body,
    );
    myDrawerDetails[id] = unsealed;
    myDrawerNotes = myDrawerNotes.map((n) => n.id == id ? unsealed : n).toList(growable: false);
    return unsealed;
  }

  @override
  Future<void> deleteMyDrawerNote(ConnectionProfile profile, String id) async {
    myDrawerDetails.remove(id);
    myDrawerNotes = myDrawerNotes.where((n) => n.id != id).toList(growable: false);
  }

  @override
  Future<DeskNoteDetail> moveMyDrawerNoteToDesk(
    ConnectionProfile profile,
    String id,
  ) async {
    final prev = await getMyDrawerNote(profile, id);
    await deleteMyDrawerNote(profile, id);
    return createDeskNote(profile, title: prev.title, kind: prev.kind, content: prev.content);
  }

  @override
  Future<void> shareMyDrawerNoteOnce(
    ConnectionProfile profile,
    String id, {
    String? message,
  }) async {}

  @override
  Future<List<UserCollectionItem>> listMyCollections(
    ConnectionProfile profile, {
    String? kind,
    String? query,
    int limit = 50,
  }) async =>
      kind == null
          ? myCollections
          : myCollections.where((c) => c.kind == kind).toList(growable: false);

  @override
  Future<UserCollectionItem> createMyCollection(
    ConnectionProfile profile, {
    required String kind,
    String? title,
    String excerpt = '',
    String note = '',
    String? mediaHash,
    String? sourceEventId,
    String? sourceSessionId,
    String? sourceHubItemId,
    String? sourceAuthor,
    int? sourceCreatedAt,
    List<String> tags = const <String>[],
  }) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    final item = UserCollectionItem(
      id: 'col_$now',
      kind: kind,
      title: title,
      excerpt: excerpt,
      note: note,
      mediaHash: mediaHash,
      sourceEventId: sourceEventId,
      sourceSessionId: sourceSessionId,
      sourceHubItemId: sourceHubItemId,
      sourceAuthor: sourceAuthor,
      sourceCreatedAt: sourceCreatedAt,
      tags: tags,
      createdAt: now,
      updatedAt: now,
    );
    myCollections = <UserCollectionItem>[item, ...myCollections];
    return item;
  }

  @override
  Future<UserCollectionItem> updateMyCollection(
    ConnectionProfile profile,
    String id, {
    String? title,
    String? note,
    List<String>? tags,
  }) async {
    final prev = myCollections.firstWhere((c) => c.id == id);
    final updated = UserCollectionItem(
      id: prev.id,
      kind: prev.kind,
      title: title ?? prev.title,
      excerpt: prev.excerpt,
      note: note ?? prev.note,
      mediaHash: prev.mediaHash,
      sourceEventId: prev.sourceEventId,
      tags: tags ?? prev.tags,
      createdAt: prev.createdAt,
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
    myCollections = myCollections.map((c) => c.id == id ? updated : c).toList(growable: false);
    return updated;
  }

  @override
  Future<void> deleteMyCollection(ConnectionProfile profile, String id) async {
    myCollections = myCollections.where((c) => c.id != id).toList(growable: false);
  }

  @override
  Future<List<ResidentDrawerEntrySummary>> listResidentDrawer(
    ConnectionProfile profile,
  ) async =>
      residentDrawerEntries;

  @override
  Future<DrawerRequestsBundle> listDrawerRequests(ConnectionProfile profile) async =>
      drawerRequests;

  @override
  Future<DrawerAccessRequestItem> requestResidentDrawerEntry(
    ConnectionProfile profile, {
    required String targetPath,
    String reason = '',
  }) async {
    residentRequestTargets.add(targetPath);
    final now = DateTime.now().millisecondsSinceEpoch;
    final req = DrawerAccessRequestItem(
      id: 'req_$now',
      requester: 'user',
      targetOwner: 'resident',
      targetId: targetPath,
      targetTitle: targetPath,
      reason: reason,
      status: 'pending',
      replyNote: '',
      createdAt: now,
    );
    residentDrawerEntries = (await listResidentDrawer(profile))
        .map(
          (e) => e.path == targetPath
              ? ResidentDrawerEntrySummary(
                  path: e.path,
                  title: e.title,
                  createdAt: e.createdAt,
                  updatedAt: e.updatedAt,
                  pendingRequestId: req.id,
                )
              : e,
        )
        .toList(growable: false);
    return req;
  }

  @override
  Future<DrawerAccessRequestItem> decideIncomingDrawerRequest(
    ConnectionProfile profile,
    String requestId, {
    required String decision,
    String replyNote = '',
  }) async {
    drawerDecisionCalls.add(<String, Object?>{
      'requestId': requestId,
      'decision': decision,
      'replyNote': replyNote,
    });
    final target = drawerRequests.incoming.firstWhere((r) => r.id == requestId);
    final nextStatus = switch (decision) {
      'approve_once' => 'approved_once',
      'move_to_desk' => 'moved_to_desk',
      _ => 'declined',
    };
    final updated = DrawerAccessRequestItem(
      id: target.id,
      requester: target.requester,
      targetOwner: target.targetOwner,
      targetId: target.targetId,
      targetTitle: target.targetTitle,
      reason: target.reason,
      status: nextStatus,
      replyNote: replyNote,
      createdAt: target.createdAt,
      decidedAt: DateTime.now().millisecondsSinceEpoch,
    );
    drawerRequests = DrawerRequestsBundle(
      incoming: drawerRequests.incoming
          .map((r) => r.id == requestId ? updated : r)
          .toList(growable: false),
      outgoing: drawerRequests.outgoing,
    );
    return updated;
  }

  @override
  Future<DrawerAccessRequestItem> cancelOutgoingDrawerRequest(
    ConnectionProfile profile,
    String requestId,
  ) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    residentDrawerEntries = residentDrawerEntries
        .map(
          (e) => e.pendingRequestId == requestId
              ? ResidentDrawerEntrySummary(
                  path: e.path,
                  title: e.title,
                  createdAt: e.createdAt,
                  updatedAt: e.updatedAt,
                )
              : e,
        )
        .toList(growable: false);
    return DrawerAccessRequestItem(
      id: requestId,
      requester: 'user',
      targetOwner: 'resident',
      targetId: '',
      targetTitle: '',
      reason: '',
      status: 'cancelled',
      replyNote: '',
      createdAt: now,
      decidedAt: now,
    );
  }

  int captureCinemaAudioCalls = 0;
  PendingCinemaAudioDraft nextCinemaAudioDraft = const PendingCinemaAudioDraft(
    mediaHash: 'cinema_audio_hash_1',
    url: '/api/v1/media/cinema_audio_hash_1',
    durationSec: 15,
    mimeType: 'audio/mp4',
    source: 'system_audio',
    label: '伴看剧声',
  );

  @override
  Future<PendingCinemaAudioDraft> captureCinemaAudioClip(
    ConnectionProfile profile, {
    int durationSec = 15,
    double secondsAgo = 0,
  }) async {
    captureCinemaAudioCalls += 1;
    return PendingCinemaAudioDraft(
      mediaHash: nextCinemaAudioDraft.mediaHash,
      url: nextCinemaAudioDraft.url,
      durationSec: durationSec.toDouble(),
      mimeType: nextCinemaAudioDraft.mimeType,
      source: nextCinemaAudioDraft.source,
      label: nextCinemaAudioDraft.label,
    );
  }

  CloudBackupStatusView nextBackupStatus = const CloudBackupStatusView();
  CloudBackupRunResult nextCloudBackupRunResult = const CloudBackupRunResult(
    ok: true,
    dryRun: false,
    targetRootDir: '/tmp/psyber-backup/default',
    snapshotFilename: 'psyber-core-20260417.tar.gz.enc',
    snapshotPath: '/tmp/psyber-backup/default/snapshots/psyber-core-20260417.tar.gz.enc',
    snapshotBytes: 4096,
    localDay: '2026-04-17',
    createdAt: 1776400000000,
  );
  BackupExportResult nextBackupExportResult = const BackupExportResult(
    filename: 'psyber-core-20260417.tar.gz.enc',
    bytes: <int>[80, 83, 89, 66, 69, 78, 67, 49],
  );
  BackupImportResult nextBackupImportResult = const BackupImportResult(
    ok: true,
    restoredDay: '2026-04-17',
    instanceId: 'default',
    restoredItems: <String>['psyber.sqlite', 'memory'],
    restoredAssetFiles: 2,
    restartRecommended: true,
  );
  int backupStatusFetchCount = 0;
  int backupRunCount = 0;
  int backupExportCount = 0;
  int backupImportBytesCount = 0;
  int backupImportPathCount = 0;
  String? lastImportedSnapshotPath;
  String? lastImportPassphrase;

  @override
  Future<CloudBackupStatusView> getBackupStatus(ConnectionProfile profile) async {
    backupStatusFetchCount += 1;
    return nextBackupStatus;
  }

  @override
  Future<CloudBackupRunResult> runCloudBackup(
    ConnectionProfile profile, {
    String? passphrase,
    bool dryRun = false,
  }) async {
    backupRunCount += 1;
    return nextCloudBackupRunResult;
  }

  @override
  Future<BackupExportResult> exportBackup(
    ConnectionProfile profile, {
    String? passphrase,
  }) async {
    backupExportCount += 1;
    return nextBackupExportResult;
  }

  @override
  Future<BackupImportResult> importBackupBytes(
    ConnectionProfile profile, {
    required List<int> bytes,
    required String filename,
    String? passphrase,
  }) async {
    backupImportBytesCount += 1;
    lastImportPassphrase = passphrase;
    return nextBackupImportResult;
  }

  @override
  Future<BackupImportResult> importBackupPath(
    ConnectionProfile profile, {
    required String snapshotPath,
    String? passphrase,
    bool restoreAssets = true,
  }) async {
    backupImportPathCount += 1;
    lastImportedSnapshotPath = snapshotPath;
    lastImportPassphrase = passphrase;
    return nextBackupImportResult;
  }

  @override
  Future<WebcamWindowState> getWebcamWindow(ConnectionProfile profile) async {
    return const WebcamWindowState(keyConfigured: false);
  }

  @override
  Future<WebcamWindowState> openWebcamWindow(
    ConnectionProfile profile, {
    String? webcamId,
    String? country,
    String? category,
    double? lat,
    double? lng,
    int? radiusKm,
  }) async {
    return const WebcamWindowState(keyConfigured: true);
  }

  @override
  Future<WebcamSnapshotResult> snapshotWebcamToMedia(
    ConnectionProfile profile,
    String webcamId,
  ) async {
    return const WebcamSnapshotResult(
      mediaHash: 'fake_webcam_hash',
      mimeType: 'image/jpeg',
    );
  }

  @override
  Future<List<WebcamFavoriteItem>> addWebcamFavorite(
    ConnectionProfile profile, {
    required String webcamId,
    String? title,
    String? location,
    String? detailUrl,
  }) async {
    return const <WebcamFavoriteItem>[];
  }

  @override
  Future<List<WebcamFavoriteItem>> removeWebcamFavorite(
    ConnectionProfile profile,
    String webcamId,
  ) async {
    return const <WebcamFavoriteItem>[];
  }

  @override
  Stream<SseEventFrame> openEventStream(
    ConnectionProfile profile, {
    required bool foreground,
    String? lastEventId,
  }) {
    streamOpenCount += 1;
    lastOpenedEventId = lastEventId;
    _streamController = StreamController<SseEventFrame>.broadcast(sync: true);
    return _streamController!.stream;
  }
}

void main() {
  test('parseSseLines 正确解析 id/event/data 帧并忽略注释行', () async {
    final lines = Stream<String>.fromIterable([
      ': heartbeat comment',
      'event: ping',
      'data: {"ts": 1234}',
      '',
      'id: 42',
      'event: turn.text',
      'data: {"turnId": "t1", "delta": "你好"}',
      '',
    ]);
    final frames = await parseSseLines(lines).toList();
    expect(frames.length, 2);
    expect(frames[0].event, 'ping');
    expect(frames[0].data['ts'], 1234);
    expect(frames[1].id, '42');
    expect(frames[1].event, 'turn.text');
    expect(frames[1].data['delta'], '你好');
  });

  testWidgets('单地址配对连接 -> 进入聊天流 -> 门楣展开与门缝纸条输入切换', (tester) async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage();
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('pair_submit_button')), findsOneWidget);

    await tester.enterText(find.byKey(const Key('pair_code_field')), 'ABCD-1234');
    await tester.tap(find.byKey(const Key('pair_submit_button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('chat_input_field')), findsOneWidget);
    expect(find.byKey(const Key('chat_voice_button')), findsOneWidget);
    expect(find.byKey(const Key('chat_send_button')), findsNothing);

    api.door = const DoorStatus(
      state: DoorState.closed,
      note: '先歇会儿',
      updatedAt: 1795046500000,
      unreadDoorNotes: 0,
    );
    api.emitSse('door.updated', {
      'state': 'closed',
      'note': '先歇会儿',
      'updatedAt': 1795046500000,
    });
    await tester.pump();

    expect(find.byKey(const Key('door_threshold_toggle')), findsNothing);
    expect(find.byKey(const Key('door_status_dot')), findsOneWidget);
    expect(find.byKey(const Key('chat_voice_button')), findsOneWidget);

    await tester.tap(find.byKey(const Key('left_drawer_button')));
    await tester.pumpAndSettle();
    expect(find.text('先歇会儿'), findsOneWidget);
    Navigator.of(tester.element(find.text('先歇会儿'))).pop();
    await tester.pumpAndSettle();

    await tester.enterText(find.byKey(const Key('chat_input_field')), '晚点再聊，放门口啦');
    await tester.pump();
    expect(find.byKey(const Key('chat_send_button')), findsOneWidget);
    expect(find.byKey(const Key('chat_voice_button')), findsNothing);
    await tester.tap(find.byKey(const Key('chat_send_button')));
    await tester.pumpAndSettle();

    expect(find.text('门缝纸条'), findsOneWidget);
    expect(find.text('晚点再聊，放门口啦'), findsOneWidget);
  });

  testWidgets('流式 thinking 默认折叠、turn.tool 进度与中止生成（含门楣回复指示与输入台三态按钮）', (tester) async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 初始空输入：显示语音输入按钮，且左侧图标与右侧按钮垂直居中对齐
    expect(find.byKey(const Key('chat_voice_button')), findsOneWidget);
    expect(find.byKey(const Key('chat_send_button')), findsNothing);
    expect(find.byKey(const Key('chat_stop_button')), findsNothing);
    final imgCenterY = tester.getCenter(find.byKey(const Key('pick_image_button'))).dy;
    final stickerCenterY = tester.getCenter(find.byKey(const Key('open_stickers_button'))).dy;
    final voiceCenterY = tester.getCenter(find.byKey(const Key('chat_voice_button'))).dy;
    expect((imgCenterY - stickerCenterY).abs(), lessThanOrEqualTo(0.5));
    expect((imgCenterY - voiceCenterY).abs(), lessThanOrEqualTo(0.5));

    // 有输入时切换为发送箭头，清空后恢复语音输入
    await tester.enterText(find.byKey(const Key('chat_input_field')), 'hello');
    await tester.pump();
    expect(find.byKey(const Key('chat_send_button')), findsOneWidget);
    expect(find.byKey(const Key('chat_voice_button')), findsNothing);
    await tester.enterText(find.byKey(const Key('chat_input_field')), '');
    await tester.pump();
    expect(find.byKey(const Key('chat_voice_button')), findsOneWidget);

    // AI 开始回复（未出字前）：气泡与输入台均明确显示正在回复 / 停止按钮（顶栏不再重复「正在回复」）
    api.emitSse('turn.start', {'turnId': 'turn_live', 'mode': 'chat'});
    await tester.pump();
    expect(find.byKey(const Key('door_replying_indicator')), findsNothing);
    expect(find.byKey(const Key('streaming_replying_placeholder')), findsOneWidget);
    expect(find.byKey(const Key('chat_stop_button')), findsOneWidget);

    api.emitSse('turn.thinking', {'turnId': 'turn_live', 'delta': '先确认对方刚刚提到的事情', 'step': 0});
    api.emitSse('turn.tool', {
      'turnId': 'turn_live',
      'callId': 'c1',
      'name': 'memory_read',
      'label': '翻看日记',
      'status': 'running',
      'step': 0,
    });
    api.emitSse('turn.expression', {
      'turnId': 'turn_live',
      'atmosphere': {'tone': 'warm', 'intensity': 'noticeable', 'durationSec': 15},
      'motion': 'nod',
    });
    api.emitSse('turn.text', {'turnId': 'turn_live', 'delta': '我在听呢。'});
    await tester.pump();

    expect(find.text('我在听呢。'), findsOneWidget);
    expect(find.text('正在翻看日记…'), findsOneWidget);
    expect(find.text('先确认对方刚刚提到的事情'), findsNothing);
    expect(find.byKey(const Key('streaming_replying_badge')), findsNothing);
    expect(find.byKey(const Key('abort_turn_button')), findsNothing);

    await tester.tap(find.byKey(const Key('thinking_toggle')));
    await tester.pumpAndSettle();
    expect(find.text('翻看日记'), findsOneWidget);
    expect(find.text('进行中'), findsOneWidget);
    expect(find.text('先确认对方刚刚提到的事情'), findsNothing);

    await tester.tap(find.text('查看思考'));
    await tester.pumpAndSettle();
    expect(find.text('先确认对方刚刚提到的事情'), findsOneWidget);

    Navigator.of(tester.element(find.byKey(const Key('thinking_body')))).pop();
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('chat_stop_button')));
    await tester.pump();
    expect(api.abortedTurnIds, ['turn_live']);
    expect(find.byKey(const Key('chat_stop_button')), findsNothing);
    expect(find.byKey(const Key('chat_voice_button')), findsOneWidget);
  });

  testWidgets('召回评测浮条默认关闭，开启后懒加载并可提交标注；切后台静默重连不弹红条', (tester) async {
    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_1',
          seq: 1,
          sessionId: 'sess_1',
          turnId: 'turn_eval_1',
          role: 'assistant',
          kind: 'chat',
          content: '记得你上次说过喜欢热红茶。',
          recallCount: 1,
          createdAt: 1795046401000,
        ),
      ]
      ..recallByTurn['turn_eval_1'] = const [
        RecallTraceItem(
          cardPath: 'daily/2026-11-20-tea.md',
          title: '喝热红茶',
          track: 'cross_vector',
          finalScore: 0.88,
        ),
        RecallTraceItem(
          cardPath: 'lessons/cowatch-pacing.md',
          title: '经验·伴看不剧透',
          track: 'lesson_hint',
          finalScore: 0.76,
          excerpt: '何时想起：一起看电影暂停或感叹画面时',
        ),
        RecallTraceItem(
          cardPath: 'lessons/late-night-tone.md',
          title: '经验·深夜语气',
          track: 'lesson_pin',
          finalScore: 0.82,
        ),
      ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    expect(find.text('想起 1 张卡'), findsNothing);
    expect(api.recallFetchCount, 0);

    await tester.tap(find.byKey(const Key('left_drawer_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('settings_button')));
    await tester.pumpAndSettle();
    // 移动端全屏两级导航：先进入「工具与设备」二级页再开启召回评测
    expect(find.byKey(const Key('settings_mobile_page')), findsOneWidget);
    await tester.tap(find.byKey(const Key('settings_mobile_item_toolsDevices')));
    await tester.pumpAndSettle();
    final toolsListScrollable = find
        .descendant(
          of: find.byKey(const Key('settings_tools_devices_list')),
          matching: find.byType(Scrollable),
        )
        .first;
    await tester.scrollUntilVisible(
      find.byKey(const Key('recall_eval_switch')),
      200,
      scrollable: toolsListScrollable,
    );
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('recall_eval_switch')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('close_settings_button')));
    await tester.pumpAndSettle();

    expect(find.text('想起 1 张卡'), findsOneWidget);
    expect(api.recallFetchCount, 0);

    await tester.tap(find.byKey(const Key('recall_capsule_turn_eval_1')));
    await tester.pumpAndSettle();
    expect(api.recallFetchCount, 1);
    expect(find.textContaining('喝热红茶'), findsOneWidget);
    expect(find.text('经验索引'), findsOneWidget);
    expect(find.text('经验固化'), findsOneWidget);
    expect(find.textContaining('经验·伴看不剧透'), findsOneWidget);

    await tester.tap(find.byKey(const Key('recall_useful_turn_eval_1_0')));
    await tester.pumpAndSettle();
    expect(api.feedbackSubmitted.length, 1);
    expect(api.feedbackSubmitted.first['verdict'], 'useful');

    final prevStreamCount = api.streamOpenCount;
    final prevHistoryCount = api.historyFetchCount;
    controller.onAppPaused();
    controller.onAppResumed();
    await tester.pumpAndSettle();
    expect(api.streamOpenCount, greaterThan(prevStreamCount));
    expect(api.historyFetchCount, greaterThan(prevHistoryCount));
    expect(controller.turnErrorNotifier.value, isNull);
  });

  testWidgets('发图上传预览并发送纯图消息，以及打开贴纸网格面板发送贴纸', (tester) async {
    final api = FakePsyberApiClient()
      ..stickers = const [
        StickerView(id: 'hug', label: '抱抱', url: ''),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(
      PsyberApp(
        controller: controller,
        imagePicker: () async => const PickedImage(
          bytes: [137, 80, 78, 71],
          filename: 'sunset.png',
          mimeType: 'image/png',
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('pick_image_button')));
    await tester.pumpAndSettle();
    expect(api.mediaUploadCount, 1);
    expect(find.byKey(const Key('pending_attachment_0')), findsOneWidget);
    expect(find.text('sunset.png'), findsOneWidget);

    await tester.tap(find.byKey(const Key('chat_send_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pending_attachment_0')), findsNothing);
    expect(api.sentPayloads.length, 1);
    expect(api.sentPayloads.first['attachments'], ['a' * 64]);

    await tester.tap(find.byKey(const Key('open_stickers_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sticker_picker_upload_button')), findsOneWidget);
    expect(find.byKey(const Key('sticker_option_hug')), findsOneWidget);

    await tester.tap(find.byKey(const Key('sticker_option_hug')));
    await tester.pumpAndSettle();
    // 选中贴纸后先暂存到输入台，不立即发出，保留继续打字的机会
    expect(api.sentPayloads.length, 1);
    expect(find.byKey(const Key('pending_sticker_chip')), findsOneWidget);
    expect(find.text('贴纸：抱抱'), findsOneWidget);

    await tester.enterText(find.byKey(const Key('chat_input_field')), '辛苦啦');
    await tester.tap(find.byKey(const Key('chat_send_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('pending_sticker_chip')), findsNothing);
    expect(api.sentPayloads.length, 2);
    expect(api.sentPayloads[1]['stickerId'], 'hug');
    expect(api.sentPayloads[1]['content'], '辛苦啦');
    expect(find.text('[贴纸：抱抱]'), findsOneWidget);
    expect(find.text('辛苦啦'), findsOneWidget);
  });

  testWidgets(
    '宽屏设置侧栏回显与保存、观影伴看槽位及 Ring 1.5 版本切换与上锁抽屉确认',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);

    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_user_1',
          seq: 1,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'chat',
          content: '第一句问候',
          createdAt: 1795046400000,
        ),
        const TimelineItem(
          id: 'ev_asst_1',
          seq: 2,
          sessionId: 'sess_1',
          turnId: 'turn_1',
          groupId: 'grp_1',
          version: 1,
          versionCount: 2,
          role: 'assistant',
          kind: 'chat',
          content: '```dart\nprint(1);\n```',
          createdAt: 1795046405000,
        ),
      ]
      ..residentDrawerEntries = const <ResidentDrawerEntrySummary>[
        ResidentDrawerEntrySummary(
          path: "night-note.md",
          title: "半夜记下的心情",
          createdAt: 1795046400000,
          updatedAt: 1795046400000,
        ),
      ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 验证代码块渲染与版本切换器（1 / 2 -> 2 / 2）
    expect(find.text('dart'), findsOneWidget);
    expect(find.text('1 / 2'), findsOneWidget);
    await tester.tap(find.byKey(const Key('version_next_ev_asst_1')));
    await tester.pumpAndSettle();
    expect(api.switchedVersions.first['version'], 2);
    expect(find.text('第 2 版回复内容'), findsOneWidget);

    // 验证桌面端平铺操作栏直接触发编辑重发与二次点击软删
    expect(find.byKey(const Key('edit_msg_ev_user_1')), findsOneWidget);
    await tester.tap(find.byKey(const Key('edit_msg_ev_user_1')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).last, '修改后的问候');
    await tester.tap(find.text('保存并重发'));
    await tester.pumpAndSettle();
    expect(find.text('修改后的问候'), findsOneWidget);

    await tester.tap(find.byKey(const Key('hover_delete_ev_user_1_v2')));
    await tester.pump();
    await tester.tap(find.byKey(const Key('hover_delete_ev_user_1_v2')));
    await tester.pumpAndSettle();
    expect(find.text('修改后的问候'), findsNothing);

    // 验证 Ring 1.5 观影伴看 SSE 槽位与结束伴看
    api.emitSse('activity.updated', {
      'session': {
        'id': 'act_1',
        'slug': 'cinema',
        'title': '星际穿越',
        'topicHint': 'interstellar',
        'status': 'active',
        'startedAt': 1795046400000,
        'lastHeartbeatAt': 1795046400000,
        'metadata': {'positionSec': 125, 'playbackState': 'playing'},
      },
    });
    await tester.pump();
    expect(find.byKey(const Key('activity_banner_slot')), findsOneWidget);
    expect(find.text('正在一起看：星际穿越'), findsOneWidget);
    await tester.tap(find.byKey(const Key('end_activity_button')));
    await tester.pumpAndSettle();
    expect(api.endedCinemaIds, ['act_1']);
    expect(find.byKey(const Key('activity_banner_slot')), findsNothing);

    // 宽屏默认展开无遮罩左侧边栏，且支持收起/再展开
    expect(find.byKey(const Key('desktop_left_sidebar')), findsOneWidget);
    expect(find.byKey(const Key('settings_button')), findsOneWidget);
    expect(find.byKey(const Key('open_desk_entry')), findsOneWidget);
    expect(find.byKey(const Key('open_bookshelf_entry')), findsOneWidget);
    expect(find.byKey(const Key('open_turntable_entry')), findsOneWidget);
    expect(find.byKey(const Key('open_cinema_entry')), findsOneWidget);
    await tester.tap(find.byKey(const Key('left_drawer_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('desktop_left_sidebar')), findsNothing);
    await tester.tap(find.byKey(const Key('left_drawer_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('desktop_left_sidebar')), findsOneWidget);

    // 宽屏点击右上角常用活动应弹出轻量 Popover，而非全屏 Drawer 遮罩
    await tester.tap(find.byKey(const Key('right_drawer_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('activity_popover_card')), findsOneWidget);
    expect(find.text('放映伴看'), findsOneWidget);
    expect(find.byType(Drawer), findsNothing);
    Navigator.of(tester.element(find.byKey(const Key('activity_popover_card')))).pop();
    await tester.pumpAndSettle();

    // 宽屏点击设置应弹出居中双栏弹层（不占右抽屉），并回显 GET /settings 内容
    await tester.tap(find.byKey(const Key('settings_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('settings_modal_dialog')), findsOneWidget);
    expect(find.byKey(const Key('close_settings_button')), findsOneWidget);
    expect(find.text('openai/gpt-4o'), findsWidgets);

    // 切到「作息与通知」分组，切换开关应立即自动保存
    await tester.tap(find.byKey(const Key('settings_nav_rhythmNotify')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('proactive_enabled_switch')));
    await tester.pumpAndSettle();
    expect(api.settingsPatches.length, 1);

    // 切到「工具与设备」分组，验证已配对设备（本机）可见且无重复「上锁的抽屉」入口
    await tester.tap(find.byKey(const Key('settings_nav_toolsDevices')));
    await tester.pumpAndSettle();
    await tester.scrollUntilVisible(
      find.text('本机'),
      250,
      scrollable: find.descendant(
        of: find.byKey(const Key('settings_tools_devices_list')),
        matching: find.byType(Scrollable),
      ).first,
    );
    await tester.pumpAndSettle();
    expect(find.text('本机'), findsOneWidget);
    expect(
      find.descendant(
        of: find.byType(SettingsPanelContent),
        matching: find.byKey(const Key('open_desk_entry')),
      ),
      findsNothing,
    );
    expect(
      find.descendant(
        of: find.byKey(const Key('desktop_left_sidebar')),
        matching: find.byKey(const Key('open_desk_entry')),
      ),
      findsOneWidget,
    );

    // 验证桌面端快捷键：Esc 关闭设置弹层；Enter 直接发送消息（Shift+Enter 换行）
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('settings_modal_dialog')), findsNothing);
    expect(find.byKey(const Key('close_settings_button')), findsNothing);

    await tester.enterText(find.byKey(const Key('chat_input_field')), '桌面回车直发');
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.pumpAndSettle();
    expect(api.sentPayloads.length, 1);
    expect(api.sentPayloads.first['content'], '桌面回车直发');

    // Spec 09 + Spec 12：从左侧边栏打开「书桌」→「TA 的抽屉」，仅展示露标题并可发起查阅请求（无强拆按钮）
    await tester.tap(find.byKey(const Key('open_desk_entry')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('desk_section_resident_drawer')));
    await tester.pumpAndSettle();
    expect(find.text('半夜记下的心情'), findsOneWidget);
    expect(find.text('确认拆封'), findsNothing);
    await tester.tap(find.text('请求看看'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('发请求'));
    await tester.pumpAndSettle();
    expect(api.residentRequestTargets, contains('night-note.md'));
    },
  );

  testWidgets('Genesis 初生向导支持选择 OpenAI 兼容并动态展开 Base URL 提交', (tester) async {
    final api = FakePsyberApiClient()
      ..genesis = const GenesisStatus(
        initialized: false,
        named: false,
        hasChatProvider: false,
        timezone: 'Asia/Shanghai',
        sleepStart: '23:30',
        sleepEnd: '07:30',
      );
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    expect(find.text('初次见面'), findsOneWidget);
    expect(find.byKey(const Key('genesis_base_url_field')), findsNothing);

    await tester.tap(find.text('OpenAI 兼容'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('genesis_base_url_field')), findsOneWidget);

    await tester.enterText(
      find.byKey(const Key('genesis_base_url_field')),
      'https://api.example.com/v1',
    );
    await tester.enterText(find.byKey(const Key('genesis_model_field')), 'deepseek-chat');
    await tester.enterText(find.byKey(const Key('genesis_apikey_field')), 'sk-test-123');
    await tester.ensureVisible(find.byKey(const Key('genesis_submit_button')));
    await tester.tap(find.byKey(const Key('genesis_submit_button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('chat_input_field')), findsOneWidget);
  });

  test('disconnect 通知服务端吊销并清空本地凭证，FileSessionStorage 在沙盒环境下安全降级', () async {
    final tempDir = await Directory.systemTemp.createTemp('psyber_session_test');
    final sessionFile = File('${tempDir.path}/client_session.json');
    final storage = FileSessionStorage(file: sessionFile);
    final api = FakePsyberApiClient();
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
      if (await tempDir.exists()) {
        await tempDir.delete(recursive: true);
      }
    });

    const profile = ConnectionProfile(
      baseUrl: 'http://localhost:3721',
      token: 'psb_test_token',
      deviceId: 'dev_sandbox_01',
      deviceName: 'Mac',
      instanceId: 'inst-001',
    );
    await storage.save(profile);
    expect(await sessionFile.exists(), isTrue);

    await controller.initialize();
    expect(controller.profileNotifier.value?.token, 'psb_test_token');

    await controller.disconnect();
    expect(api.revokeCount, 1);
    expect(api.lastRevokedDeviceId, 'dev_sandbox_01');
    expect(await sessionFile.exists(), isFalse);
    expect(controller.profileNotifier.value, isNull);
    expect(controller.connectionNotifier.value, ConnectionPhase.unpaired);
  });

  test('loadOlderHistory 翻页后触发 refreshSnapshot 不丢失旧消息，且 door.updated 开门清零未读纸条', () async {
    final api = _PaginatedFakeApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await Future<void>.delayed(Duration.zero);
    expect(controller.timelineNotifier.value.map((e) => e.id).toList(), ['ev_2']);
    expect(controller.hasMoreHistory, isTrue);

    await controller.loadOlderHistory();
    expect(controller.timelineNotifier.value.map((e) => e.id).toList(), ['ev_1', 'ev_2']);
    expect(controller.hasMoreHistory, isFalse);

    api.latestItems.add(
      const TimelineItem(
        id: 'ev_3',
        seq: 3,
        sessionId: 'sess_1',
        role: 'assistant',
        kind: 'chat',
        content: '最新一条回复',
        createdAt: 1795046403000,
      ),
    );
    api.emitSse('turn.done', {'turnId': 't_3'});
    await Future<void>.delayed(Duration.zero);
    expect(
      controller.timelineNotifier.value.map((e) => e.id).toList(),
      ['ev_1', 'ev_2', 'ev_3'],
    );
    expect(controller.hasMoreHistory, isFalse);

    api.emitSse('door.updated', {'state': 'closed', 'note': '休息', 'unreadDoorNotes': 2});
    expect(controller.doorNotifier.value.unreadDoorNotes, 2);

    api.emitSse('door.updated', {'state': 'open', 'note': null});
    expect(controller.doorNotifier.value.unreadDoorNotes, 0);
  });

  testWidgets(
    'macOS 最小窄窗 420x560 下门楣顶栏不产生 RenderFlex 溢出',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(420, 560);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient()
        ..door = const DoorStatus(
          state: DoorState.open,
          note: '正在看书',
          updatedAt: 1795046400000,
          unreadDoorNotes: 3,
        );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 移动端顶栏已移除中央胶囊，仅保留左右悬浮按钮（有未读纸条时左按钮显示状态色点）
      expect(find.byKey(const Key('door_threshold_toggle')), findsNothing);
      expect(find.byKey(const Key('left_drawer_button')), findsOneWidget);
      expect(find.byKey(const Key('right_drawer_button')), findsOneWidget);
      expect(find.byKey(const Key('door_status_dot')), findsOneWidget);
      expect(find.text('Psyber'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets('turn.error 渲染内联 FailureLine 并原地重试，turn.silence 渲染 SilenceLine', (
    tester,
  ) async {
    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_1',
          seq: 1,
          sessionId: 'sess_1',
          turnId: 'turn_1',
          role: 'user',
          kind: 'chat',
          content: '今天风很大',
          createdAt: 1795046401000,
        ),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    api.emitSse('turn.error', {
      'turnId': 'turn_1',
      'code': 'PROVIDER_ERROR',
      'message': '上游模型服务暂时超时',
      'retryable': true,
    });
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('failure_line')), findsOneWidget);
    expect(find.text('上一轮中断 · 模型服务暂时没有响应'), findsOneWidget);
    expect(find.text('今天风很大'), findsOneWidget);

    await tester.tap(find.byKey(const Key('retry_failed_turn_button')));
    await tester.pumpAndSettle();

    expect(api.retriedTurnIds, ['turn_1']);
    expect(find.text('今天风很大'), findsOneWidget);
    expect(find.byKey(const Key('failure_line')), findsNothing);

    api.emitSse('turn.silence', {'turnId': 'turn_2', 'ownTime': false});
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('silence_line')), findsOneWidget);
    expect(find.byKey(const Key('failure_line')), findsNothing);
  });

  testWidgets('TurnJournalCard 聚合思考与非隐私工具，看屏独立展示，换模型显示分割线', (
    tester,
  ) async {
    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_1',
          seq: 1,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'chat',
          content: '我记得你上次说喜欢乌龙茶。',
          model: 'claude-sonnet',
          thinking: '先翻翻之前提到的口味',
          toolSummary: [
            ToolSummaryItem(name: 'recall_memory', label: '翻看记忆库', ok: true, kind: 'memory'),
            ToolSummaryItem(name: 'look_at_screen', label: '看一眼屏幕', ok: true, kind: 'screen'),
          ],
          createdAt: 1795046401000,
        ),
        const TimelineItem(
          id: 'ev_2',
          seq: 2,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'chat',
          content: '现在切换过来继续聊。',
          model: 'gpt-4o',
          createdAt: 1795046402000,
        ),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    expect(find.byType(TurnJournalCard), findsOneWidget);
    expect(find.byType(ScreenToolCard), findsOneWidget);
    expect(find.byKey(const Key('model_switch_gpt-4o')), findsOneWidget);
    final expectedFinishedPhrase = TurnJournalCard.pickPhrase(
      '先翻翻之前提到的口味',
      isStreaming: false,
    );
    expect(find.text('$expectedFinishedPhrase · 翻看记忆库'), findsOneWidget);
    expect(find.text('看一眼屏幕'), findsOneWidget);

    await tester.tap(find.byKey(const Key('thinking_toggle')));
    await tester.pumpAndSettle();
    expect(find.textContaining('翻看记忆库'), findsWidgets);
    expect(find.byKey(const Key('thinking_body')), findsNothing);

    await tester.tap(find.text('查看思考'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('thinking_body')), findsOneWidget);
    expect(find.textContaining('先翻翻之前提到的口味'), findsOneWidget);
  });

  testWidgets('草稿自动保存并恢复，且短视频消息渲染 VideoTile', (tester) async {
    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_1',
          seq: 1,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'chat',
          content: '给你看一小段窗外雨景',
          videoClip: VideoClipInfo(durationSec: 6.0, frameHashes: ['h1', 'h2']),
          createdAt: 1795046401000,
        ),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );

    final c1 = AppController(api: api, storage: storage);
    await c1.initialize();
    await tester.pumpWidget(PsyberApp(controller: c1));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('video_tile_card')), findsOneWidget);
    expect(find.text('0:06'), findsOneWidget);

    await tester.enterText(find.byKey(const Key('chat_input_field')), '还没说完的一半');
    await tester.pump();
    expect(await storage.loadDraft(), '还没说完的一半');

    await tester.pumpWidget(const SizedBox.shrink());
    await api.closeStream();
    c1.dispose();

    final c2 = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      c2.dispose();
    });
    await c2.initialize();
    await tester.pumpWidget(PsyberApp(controller: c2));
    await tester.pumpAndSettle();

    final field = tester.widget<TextField>(find.byKey(const Key('chat_input_field')));
    expect(field.controller?.text, '还没说完的一半');
  });

  testWidgets(
    '移动端 Enter 不直接发送而是换行',
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
    (tester) async {
      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.enterText(find.byKey(const Key('chat_input_field')), '第一行');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();

      expect(api.sentPayloads, isEmpty);
    },
  );

  testWidgets(
    '桌面端 Enter 发送且侧边栏支持手动存记忆换段',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.enterText(find.byKey(const Key('chat_input_field')), '桌面端直接回车发出');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();

      expect(api.sentPayloads, hasLength(1));
      expect(api.sentPayloads.single['content'], '桌面端直接回车发出');
      expect(find.byKey(const Key('manual_wrap_up_button')), findsNothing);

      // 通过 /wrap 快捷指令触发存记忆换段
      await tester.enterText(find.byKey(const Key('chat_input_field')), '/wrap');
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('slash_cmd_wrap')), findsOneWidget);
      await tester.tap(find.byKey(const Key('slash_cmd_wrap')));
      await tester.pumpAndSettle();

      expect(api.wrapUpCallCount, 1);
      expect(find.text('已收拢这段记忆，开启新一段'), findsOneWidget);
    },
  );

  testWidgets('3 秒二次点击防误触删除 + 双向社交撤回占位显示', (tester) async {
    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_u1',
          seq: 1,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'chat',
          content: '发错窗口的一句话',
          createdAt: 1795046401000,
        ),
        const TimelineItem(
          id: 'ev_a1',
          seq: 2,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'chat',
          content: '测试可删除的回复',
          createdAt: 1795046402000,
        ),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 删除需要两步点击（首击显示「再点删除」不删，二次点击才删除）
    await tester.tap(find.byKey(const Key('hover_delete_ev_a1')));
    await tester.pump();
    expect(find.text('再点删除'), findsOneWidget);
    expect(find.text('测试可删除的回复'), findsOneWidget);

    await tester.tap(find.byKey(const Key('hover_delete_ev_a1')));
    await tester.pumpAndSettle();
    expect(find.text('测试可删除的回复'), findsNothing);

    // 2. 用户一键撤回自己的消息 -> 变为居中占位「你撤回了一条消息」
    await tester.tap(find.byKey(const Key('hover_retract_ev_u1')));
    await tester.pumpAndSettle();
    expect(api.retractedIds, ['ev_u1']);
    expect(find.text('发错窗口的一句话'), findsNothing);
    expect(find.text('你撤回了一条消息'), findsOneWidget);

    // 3. Psyber 侧撤回通过 SSE 同步 -> 默认显示「Psyber撤回了一条消息」；定名后更新为名字
    api.emitSse('message.updated', {
      'action': 'retract',
      'retractedId': 'ev_a2',
      'message': {
        'id': 'ev_a2',
        'seq': 3,
        'sessionId': 'sess_1',
        'role': 'assistant',
        'kind': 'chat',
        'content': '',
        'retracted': true,
        'retractedBy': 'resident',
        'createdAt': 1795046403000,
      },
    });
    await tester.pumpAndSettle();
    expect(find.text('Psyber撤回了一条消息'), findsOneWidget);

    api.emitSse('identity.updated', {
      'residentName': '阿序',
      'residentPronoun': '她',
      'named': true,
      'userName': '小川',
      'userPronoun': '他',
    });
    await tester.pumpAndSettle();
    expect(find.text('阿序撤回了一条消息'), findsOneWidget);
  });

  testWidgets('折叠分享卡首次点开上报拆阅回执 + 关门态二次确认一次性紧急直达', (tester) async {
    final api = FakePsyberApiClient()
      ..door = const DoorStatus(
        state: DoorState.closed,
        note: '先静一静',
        updatedAt: 1795046400000,
        unreadDoorNotes: 0,
      )
      ..history = [
        const TimelineItem(
          id: 'ev_share_1',
          seq: 1,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'chat',
          content: '写了一小段随笔递给你。',
          shares: [
            ShareCardItem(
              id: 'sh_1',
              title: '雨夜随笔',
              content: '窗外下雨了，顺手记几句。',
              createdAt: 1795046401000,
            ),
          ],
          createdAt: 1795046401000,
        ),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 分享卡默认折叠：仅显示标题，不展示正文，且未上报拆阅
    expect(find.text('雨夜随笔'), findsOneWidget);
    expect(find.text('窗外下雨了，顺手记几句。'), findsNothing);
    expect(api.openedShareIds, isEmpty);

    // 点击展开后显示正文并上报一次拆阅回执
    await tester.tap(find.byKey(const Key('share_card_toggle_sh_1')));
    await tester.pumpAndSettle();
    expect(find.text('窗外下雨了，顺手记几句。'), findsOneWidget);
    expect(api.openedShareIds, ['sh_1']);

    // 关门态不再展示常驻「有急事」顶栏，改由 /urgent 指令唤起二次确认 -> 挂上 [紧急 ×] 芯片 -> 发完自动复位
    expect(find.byKey(const Key('urgent_channel_button')), findsNothing);
    await tester.enterText(find.byKey(const Key('chat_input_field')), '/urgent');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('slash_cmd_urgent')), findsOneWidget);
    await tester.tap(find.byKey(const Key('slash_cmd_urgent')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('confirm_urgent_channel_button')), findsOneWidget);
    await tester.tap(find.byKey(const Key('confirm_urgent_channel_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('composer_modifier_chip_urgent')), findsOneWidget);

    await tester.enterText(find.byKey(const Key('chat_input_field')), '急事直达测试');
    await tester.pump();
    await tester.tap(find.byKey(const Key('chat_send_button')));
    await tester.pumpAndSettle();

    expect(api.sentPayloads.length, 1);
    expect(api.sentPayloads.first['urgent'], true);
    expect(find.text('紧急直达'), findsOneWidget);
    // 发完自动清空 [紧急 ×] 修饰芯片，复位回门缝纸条态
    expect(find.byKey(const Key('composer_modifier_chip_urgent')), findsNothing);
  });

  testWidgets(
    '左侧边栏顶部双人状态卡支持快捷留心绪与一键切换勿扰',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient()
        ..door = const DoorStatus(
          state: DoorState.open,
          note: '正在听黑胶',
          updatedAt: 1795046400000,
          unreadDoorNotes: 0,
        );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('dual_status_card')), findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const Key('dual_status_card')),
          matching: find.text('正在听黑胶'),
        ),
        findsOneWidget,
      );

      // 一键切换勿扰
      await tester.tap(find.byKey(const Key('user_dnd_toggle')));
      await tester.pumpAndSettle();
      expect(api.userStatus.undisturbed, isTrue);
      expect(find.text('勿扰中'), findsOneWidget);

      // 点击心绪气泡写下一句心绪
      await tester.tap(find.byKey(const Key('user_mood_bubble')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('user_mood_input')), '有点累，刚下班');
      await tester.tap(find.byKey(const Key('user_mood_save_button')));
      await tester.pumpAndSettle();

      expect(api.userStatus.moodText, '有点累，刚下班');
      expect(find.text('有点累，刚下班'), findsOneWidget);
    },
  );

  testWidgets(
    '设置页支持一键测连通、思考档位、消耗统计、双人头像上传与 5 套暖调色板切换',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(
        PsyberApp(
          controller: controller,
          imagePicker: () async => const PickedImage(
            bytes: [137, 80, 78, 71],
            filename: 'avatar.png',
            mimeType: 'image/png',
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 1. 验证主界面高频快捷层：头像浮窗（模型与思考深度）+ 侧边栏快捷外观浮层
      expect(find.byKey(const Key('composer_thinking_button')), findsNothing);
      await tester.tap(find.byKey(const Key('quick_resident_avatar')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('composer_thinking_popover')), findsOneWidget);
      expect(find.byKey(const Key('avatar_view_button_resident')), findsOneWidget);
      expect(find.byKey(const Key('avatar_change_button_resident')), findsOneWidget);
      await tester.tap(find.byKey(const Key('quick_thinking_low')));
      await tester.pumpAndSettle();
      expect(api.settingsPatches.isNotEmpty, isTrue);

      await tester.tap(find.byKey(const Key('quick_appearance_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('appearance_popover_card')), findsOneWidget);
      await tester.tap(find.byKey(const Key('theme_mode_dark')));
      await tester.pumpAndSettle();
      expect(controller.themeModeNotifier.value, ThemeMode.dark);
      expect(controller.paletteNotifier.value, PsyberPalette.obsidianNight);
      await tester.tapAt(const Offset(600, 300));
      await tester.pumpAndSettle();

      // 2. 验证居中双栏设置弹层：模型配置 / 模型服务商 / 用量 / 居所与外观 / 工具与设备
      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('settings_modal_dialog')), findsOneWidget);

      await tester.tap(find.byKey(const Key('chat_params_toggle')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('thinking_level_high')));
      await tester.pumpAndSettle();
      expect(api.settingsPatches.length, greaterThanOrEqualTo(2));

      await tester.tap(find.byKey(const Key('chat_context_limit_120000')));
      await tester.pumpAndSettle();
      expect(
        api.settingsPatches.last,
        equals({
          'llm': {
            'contextLimits': {'chat': 120000},
          },
        }),
      );
      await tester.tap(find.byKey(const Key('chat_context_limit_auto')));
      await tester.pumpAndSettle();
      expect(
        api.settingsPatches.last,
        equals({
          'llm': {
            'contextLimits': {'chat': null},
          },
        }),
      );

      await tester.tap(find.byKey(const Key('settings_nav_modelProviders')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('test_llm_button')));
      await tester.pumpAndSettle();
      expect(api.llmTestCount, 1);
      expect(find.textContaining('连通正常 · 128 ms'), findsOneWidget);

      await tester.tap(find.byKey(const Key('settings_nav_usage')));
      await tester.pumpAndSettle();
      expect(find.textContaining('0.0125'), findsWidgets);
      expect(find.textContaining('42.9%'), findsWidgets);

      await tester.tap(find.byKey(const Key('settings_nav_appearance')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('upload_user_avatar_button')));
      await tester.pumpAndSettle();
      expect(api.uploadedAvatars, ['user']);
      expect(find.text('我的头像已更新'), findsOneWidget);

      await tester.tap(find.byKey(const Key('theme_mode_light')));
      await tester.pumpAndSettle();
      expect(controller.paletteNotifier.value, PsyberPalette.warmPaper);

      await tester.tap(find.byKey(const Key('theme_mode_dark')));
      await tester.pumpAndSettle();
      expect(controller.paletteNotifier.value, PsyberPalette.obsidianNight);

      await tester.tap(find.byKey(const Key('settings_nav_toolsDevices')));
      await tester.pumpAndSettle();
      final toolsListScrollable = find
          .descendant(
            of: find.byKey(const Key('settings_tools_devices_list')),
            matching: find.byType(Scrollable),
          )
          .first;
      await tester.scrollUntilVisible(
        find.byKey(const Key('recall_eval_switch')),
        200,
        scrollable: toolsListScrollable,
      );
      await tester.pumpAndSettle();
      final switches = tester.widgetList<CupertinoSwitch>(find.byType(CupertinoSwitch));
      expect(switches, isNotEmpty);
      expect(switches.first.activeTrackColor, PsyberColors.dark.accent);

      await tester.tap(find.byKey(const Key('close_settings_button')));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desk_section_my_drawer')));
      await tester.pumpAndSettle();
      expect(find.byType(DrawerPage), findsWidgets);
      await tester.tap(find.byKey(const Key('nav_chat_entry')));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('quick_appearance_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('theme_mode_light')));
      await tester.pumpAndSettle();
      expect(controller.paletteNotifier.value, PsyberPalette.warmPaper);
      expect(find.byKey(const Key('paper_grain_overlay')), findsNothing);
    },
  );

  testWidgets(
    '左侧栏双人头像浮窗支持居民与用户更换头像及查看原图预览',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(
        PsyberApp(
          controller: controller,
          imagePicker: () async => const PickedImage(
            bytes: [137, 80, 78, 71],
            filename: 'avatar.png',
            mimeType: 'image/png',
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 1. 居民头像浮窗：更换头像 -> 上传 resident -> 再次打开点击查看原图弹出预览框
      await tester.tap(find.byKey(const Key('quick_resident_avatar')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('composer_thinking_popover')), findsOneWidget);
      await tester.tap(find.byKey(const Key('avatar_change_button_resident')));
      await tester.pumpAndSettle();
      expect(api.uploadedAvatars, contains('resident'));

      await tester.tap(find.byKey(const Key('quick_resident_avatar')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('avatar_view_button_resident')));
      await tester.pumpAndSettle();
      expect(find.text('Psyber头像'), findsOneWidget);
      Navigator.of(tester.element(find.text('Psyber头像'))).pop();
      await tester.pumpAndSettle();
      expect(find.text('Psyber头像'), findsNothing);

      // 2. 用户头像浮窗：不含模型思考区块，支持更换头像与查看原图预览
      await tester.tap(find.byKey(const Key('quick_user_avatar')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('user_avatar_popover')), findsOneWidget);
      expect(find.byKey(const Key('quick_thinking_low')), findsNothing);
      await tester.tap(find.byKey(const Key('avatar_change_button_user')));
      await tester.pumpAndSettle();
      expect(api.uploadedAvatars, containsAll(<String>['resident', 'user']));

      await tester.tap(find.byKey(const Key('quick_user_avatar')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('avatar_view_button_user')));
      await tester.pumpAndSettle();
      expect(find.text('我头像'), findsOneWidget);
    },
  );

  testWidgets(
    '外部 MCP 预设添加、重连与同步高风险工具审批确认卡',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 1. 收到 turn.approval_required 时展示同步审批卡，点击允许后调用审批接口并收起卡片
      api.emitSse('turn.approval_required', {
        'approvalId': 'apr_1',
        'turnId': 'turn_mcp_1',
        'toolName': 'mcp.fetch.get',
        'summary': '抓取公开网页正文',
        'arguments': {'url': 'https://example.com'},
        'expiresAt': 1795046999000,
      });
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('tool_approval_card')), findsOneWidget);
      expect(find.textContaining('mcp.fetch.get'), findsOneWidget);

      await tester.tap(find.byKey(const Key('approval_allow_once_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('tool_approval_card')), findsNothing);
      expect(api.resolvedApprovals.length, 1);
      expect(api.resolvedApprovals.first['decision'], 'allow');

      // 2. 在设置弹层的独立「MCP 扩展」分组通过预设添加外部 MCP 服务器并验证重连按钮
      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_mcpExtensions')));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('mcp_add_preset_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('mcp_preset_fetch')));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.byKey(const Key('mcp_save_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('mcp_save_button')));
      await tester.pumpAndSettle();

      await tester.ensureVisible(find.byKey(const Key('mcp_reconnect_fetch')));
      await tester.pumpAndSettle();
      expect(find.text('fetch'), findsOneWidget);
      expect(find.text('已连接 · 2 工具'), findsOneWidget);

      await tester.tap(find.byKey(const Key('mcp_reconnect_fetch')));
      await tester.pumpAndSettle();
      expect(api.reconnectedMcpIds, ['fetch']);
    },
  );

  testWidgets('工具轮次断流重连保留流式进度并按 turn.text / message.created 无缝恢复显示', (tester) async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 工具轮次开始，客户端已看到思考链与工具调用进度
    api.activeTurnId = 'turn_tool_reconn';
    api.emitSse('turn.start', {'turnId': 'turn_tool_reconn', 'mode': 'chat'}, id: '1');
    api.emitSse(
      'turn.thinking',
      {'turnId': 'turn_tool_reconn', 'delta': '先查一下旧笔记'},
      id: '2',
    );
    api.emitSse(
      'turn.tool',
      {
        'turnId': 'turn_tool_reconn',
        'callId': 'tc_1',
        'name': 'glob',
        'label': '翻了翻记忆目录',
        'status': 'done',
      },
      id: '3',
    );
    await tester.pump();
    final expectedStreamingPhrase = TurnJournalCard.pickPhrase(
      '先查一下旧笔记',
      isStreaming: true,
    );
    expect(find.text(expectedStreamingPhrase), findsOneWidget);
    expect(find.byKey(const Key('thinking_stream_ticker')), findsOneWidget);

    // 2. 模拟短暂重连：activeTurnId 仍在服务端运行，重连不应清空已收到的流式思考链与工具进度
    await controller.connectAndSync();
    await tester.pump();
    expect(controller.activeTurnNotifier.value?.turnId, 'turn_tool_reconn');
    expect(controller.activeTurnNotifier.value?.thinking, '先查一下旧笔记');
    expect(controller.activeTurnNotifier.value?.tools.length, 1);

    // 3. 即使极端情况下 activeTurnNotifier 为空且错过 turn.start，后续 turn.text 也能自动恢复流式气泡
    controller.activeTurnNotifier.value = null;
    api.emitSse(
      'turn.text',
      {'turnId': 'turn_tool_reconn', 'delta': '我查到了，'},
      id: '4',
    );
    api.emitSse(
      'turn.text',
      {'turnId': 'turn_tool_reconn', 'delta': '内容在这里。'},
      id: '5',
    );
    await tester.pump();
    expect(find.text('我查到了，内容在这里。'), findsOneWidget);

    // 4. 服务端持久化后通过 message.created 落入时间线并无缝收起流式占位
    api.activeTurnId = null;
    api.emitSse(
      'message.created',
      {
        'message': {
          'id': 'ev_tool_1',
          'seq': 10,
          'sessionId': 'sess_1',
          'turnId': 'turn_tool_reconn',
          'role': 'assistant',
          'kind': 'chat',
          'content': '我查到了，内容在这里。',
          'thinking': '先查一下旧笔记',
          'toolSummary': [
            {'name': 'glob', 'label': '翻了翻记忆目录', 'ok': true, 'kind': 'general'},
          ],
          'createdAt': 1795046499000,
        },
      },
      id: '6',
    );
    await tester.pump();
    expect(controller.activeTurnNotifier.value, isNull);
    expect(find.text('我查到了，内容在这里。'), findsOneWidget);
    expect(find.byKey(const Key('streaming_bubble')), findsNothing);
  });

  testWidgets('冷启动重开客户端时，若服务端仍在回复中则立即恢复发送按钮忙碌态并衔接 SSE 序号', (tester) async {
    final api = FakePsyberApiClient()
      ..activeTurnId = 'turn_reopened_busy'
      ..latestStreamSeq = 42
      ..history.add(
        const TimelineItem(
          id: 'ev_u_reopen',
          seq: 1,
          sessionId: 'sess_1',
          turnId: 'turn_reopened_busy',
          role: 'user',
          kind: 'chat',
          content: '帮我查一下今天的天气',
          createdAt: 1795046400000,
        ),
      );
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-reopen-busy',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 刚重开客户端即应恢复忙碌态：发送键切为停止生成按钮，时间线展示「正在回复…」且 SSE 携带快照序号续传
    expect(controller.activeTurnNotifier.value?.turnId, 'turn_reopened_busy');
    expect(api.lastOpenedEventId, '42');
    expect(find.byKey(const Key('chat_stop_button')), findsOneWidget);
    expect(find.byKey(const Key('streaming_replying_placeholder')), findsOneWidget);

    // 2. 服务端落盘并推送 message.created + turn.done，自动退出忙碌态且保留回复内容
    api.activeTurnId = null;
    api.history.add(
      const TimelineItem(
        id: 'ev_a_reopen',
        seq: 2,
        sessionId: 'sess_1',
        turnId: 'turn_reopened_busy',
        role: 'assistant',
        kind: 'chat',
        content: '今天晴转多云。',
        createdAt: 1795046405000,
      ),
    );
    api.emitSse(
      'message.created',
      {
        'message': {
          'id': 'ev_a_reopen',
          'seq': 2,
          'sessionId': 'sess_1',
          'turnId': 'turn_reopened_busy',
          'role': 'assistant',
          'kind': 'chat',
          'content': '今天晴转多云。',
          'createdAt': 1795046405000,
        },
      },
      id: '43',
    );
    api.emitSse('turn.done', {'turnId': 'turn_reopened_busy', 'mode': 'chat'}, id: '44');
    await tester.pumpAndSettle();

    expect(controller.activeTurnNotifier.value, isNull);
    expect(find.byKey(const Key('chat_stop_button')), findsNothing);
    expect(find.text('今天晴转多云。'), findsOneWidget);
  });

  test('主动唤醒流式回复期间若快照暂未带回 activeTurnId，不误清空正在流式的 wake 气泡', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-wake-keep',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();
    api.emitSse('turn.start', {'turnId': 'turn_wake_live', 'mode': 'wake'}, id: '1');
    api.emitSse('turn.text', {'turnId': 'turn_wake_live', 'delta': '早安，刚醒来想起你。'}, id: '2');
    expect(controller.activeTurnNotifier.value?.turnId, 'turn_wake_live');
    expect(controller.activeTurnNotifier.value?.mode, 'wake');

    // 即使快照返回 activeTurnId=null 且历史中尚未落盘该回复，在实时 SSE 在线时也不得误清进行中的 wake 流式态
    api.activeTurnId = null;
    await controller.refreshSnapshot();
    expect(controller.activeTurnNotifier.value?.turnId, 'turn_wake_live');
    expect(controller.activeTurnNotifier.value?.text, '早安，刚醒来想起你。');

    // 若断线重连（_sseSub 为空）且服务端已返回 latestStreamSeq 同时明确无在途轮次，说明该 wake 已异常终止，应及时清理忙碌态
    api.latestStreamSeq = 12;
    await controller.connectAndSync();
    expect(controller.activeTurnNotifier.value, isNull);

    // 重新进入流式 wake 后，一旦该 wake 回复已落盘进历史，快照刷新应正常收起流式态
    api.emitSse('turn.start', {'turnId': 'turn_wake_live', 'mode': 'wake'}, id: '13');
    api.emitSse('turn.text', {'turnId': 'turn_wake_live', 'delta': '早安，刚醒来想起你。'}, id: '14');
    api.history.add(
      const TimelineItem(
        id: 'ev_wake_done',
        seq: 1,
        sessionId: 'sess_1',
        turnId: 'turn_wake_live',
        role: 'assistant',
        kind: 'wake',
        content: '早安，刚醒来想起你。',
        createdAt: 1795046410000,
      ),
    );
    await controller.refreshSnapshot();
    expect(controller.activeTurnNotifier.value, isNull);
  });

  test('多步唤醒轮启动后中途打开客户端：按 activeTurn 快照立即还原多步进度并无缝接收后续实时流', () async {
    final parsedPage = HistoryPage.fromJson({
      'items': const <Object>[],
      'hasMore': false,
      'latestEventSeq': 10,
      'activeTurnId': 'turn_wake_mid_open',
      'latestStreamSeq': 88,
      'activeTurn': {
        'turnId': 'turn_wake_mid_open',
        'mode': 'wake',
        'thinking': '先翻翻近期状态。\n\n准备打招呼。',
        'text': '早安，刚看了笔记',
        'blocks': [
          {'type': 'text', 'text': '早安，刚看了笔记'},
        ],
        'expressions': const <Object>[],
        'tools': [
          {
            'turnId': 'turn_wake_mid_open',
            'callId': 'tc_mid_1',
            'name': 'read',
            'label': '趁你不在，翻看了旧笔记',
            'kind': 'general',
            'status': 'done',
            'step': 0,
          },
        ],
        'journalSteps': [
          {
            'step': 0,
            'thinking': '先翻翻近期状态。',
            'tools': [
              {
                'turnId': 'turn_wake_mid_open',
                'callId': 'tc_mid_1',
                'name': 'read',
                'label': '趁你不在，翻看了旧笔记',
                'kind': 'general',
                'status': 'done',
                'step': 0,
              },
            ],
          },
          {
            'step': 1,
            'thinking': '准备打招呼。',
            'tools': const <Object>[],
          },
        ],
      },
    });
    expect(parsedPage.activeTurn, isNotNull);
    expect(parsedPage.activeTurn!.mode, 'wake');
    expect(parsedPage.activeTurn!.tools.length, 1);
    expect(parsedPage.activeTurn!.journalSteps.length, 2);

    final api = FakePsyberApiClient()
      ..activeTurnId = parsedPage.activeTurnId
      ..activeTurn = parsedPage.activeTurn
      ..latestStreamSeq = parsedPage.latestStreamSeq;
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-wake-mid',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();

    // 1. 刚打开客户端即完整还原多步工具与前缀正文，且 SSE 从 88 续传
    expect(api.lastOpenedEventId, '88');
    expect(controller.activeTurnNotifier.value?.turnId, 'turn_wake_mid_open');
    expect(controller.activeTurnNotifier.value?.mode, 'wake');
    expect(controller.activeTurnNotifier.value?.tools.length, 1);
    expect(controller.activeTurnNotifier.value?.text, '早安，刚看了笔记');

    // 2. 即使同轮再收到 turn.start 也不清空已还原的工具与正文，后续 turn.text 实时续拼
    api.emitSse('turn.start', {'turnId': 'turn_wake_mid_open', 'mode': 'wake'}, id: '89');
    api.emitSse('turn.text', {'turnId': 'turn_wake_mid_open', 'delta': '，记得带伞。'}, id: '90');
    expect(controller.activeTurnNotifier.value?.tools.length, 1);
    expect(controller.activeTurnNotifier.value?.text, '早安，刚看了笔记，记得带伞。');
  });

  test('唤醒或忙碌排队期间收到 message.updated(reorder) 时，客户端按新 seq 即时重排用户消息到回复轮之前', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-reorder',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();

    // 模拟排队用户消息先以 seq=10 入列，随后唤醒轮以 seq=11/12 落盘
    api.emitSse(
      'message.created',
      {
        'message': {
          'id': 'ev_user_queued',
          'seq': 10,
          'sessionId': 'sess_1',
          'turnId': 'turn_u1',
          'role': 'user',
          'kind': 'chat',
          'content': '早安呀',
          'createdAt': 1795046400000,
        },
      },
      id: '1',
    );
    api.emitSse(
      'message.created',
      {
        'message': {
          'id': 'ev_wake_trigger',
          'seq': 11,
          'sessionId': 'sess_1',
          'turnId': 'turn_w1',
          'role': 'user',
          'kind': 'wake_trigger',
          'content': '早晨唤醒',
          'wakePhrase': '自己醒来了一会儿',
          'createdAt': 1795046401000,
        },
      },
      id: '2',
    );
    api.emitSse(
      'message.created',
      {
        'message': {
          'id': 'ev_wake_reply',
          'seq': 12,
          'sessionId': 'sess_1',
          'turnId': 'turn_w1',
          'role': 'assistant',
          'kind': 'wake',
          'content': '刚醒来晒晒太阳',
          'createdAt': 1795046402000,
        },
      },
      id: '3',
    );

    // 服务端开跑排队轮时下发 reorder，将 ev_user_queued 顺延至 seq=13
    api.emitSse(
      'message.updated',
      {
        'action': 'reorder',
        'message': {
          'id': 'ev_user_queued',
          'seq': 13,
          'sessionId': 'sess_1',
          'turnId': 'turn_u1',
          'role': 'user',
          'kind': 'chat',
          'content': '早安呀',
          'createdAt': 1795046402000,
        },
      },
      id: '4',
    );

    expect(
      controller.timelineNotifier.value.map((e) => '${e.id}:${e.seq}').toList(),
      ['ev_wake_trigger:11', 'ev_wake_reply:12', 'ev_user_queued:13'],
    );
  });

  test('网易云播放中切换音质档位重载成功后回推最新状态，解析失败时回推 isPlaying: false', () async {
    final api = FakePsyberApiClient();
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      neteaseQuality: 'exhigh',
      neteaseAuth: NeteaseAuthStatusView(
        enabled: true,
        isLoggedIn: true,
        nickname: '测试听众',
        userId: 1001,
      ),
    );
    var nextStreamUrl = 'http://localhost:3100/stream/exhigh.mp3';
    api.musicParseOverride = (trackId) async => MusicTrackView(
          id: trackId,
          source: 'netease',
          externalId: '888',
          title: '测试曲目',
          artist: '测试乐队',
          streamUrl: nextStreamUrl,
          lrcText: '',
        );
    final bridge = _FakeMusicBridge();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3100',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(
      api: api,
      storage: storage,
      lanDiscovery: const _FakeLanDiscoveryService(<DiscoveredServer>[]),
      musicBridge: bridge,
    );
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();
    await Future<void>.delayed(Duration.zero);
    await controller.musicController.playTrack(
      const MusicTrackView(
        id: 'netease:888',
        source: 'netease',
        externalId: '888',
        title: '测试曲目',
        artist: '测试乐队',
      ),
    );
    expect(controller.musicController.isPlaying, isTrue);
    api.musicStatePatches.clear();

    // 1. 切换至 hires 成功重载：原生收到新直链且向服务端回推 isPlaying: true 与新 streamUrl
    nextStreamUrl = 'http://localhost:3100/stream/hires.flac';
    await controller.musicController.updateNeteaseQuality('hires');
    expect(bridge.playCalls.last['url'], 'http://localhost:3100/stream/hires.flac');
    expect(api.musicStatePatches, isNotEmpty);
    expect(api.musicStatePatches.last['isPlaying'], isTrue);
    expect(
      api.musicOverview.state.currentTrack?.streamUrl,
      'http://localhost:3100/stream/hires.flac',
    );

    // 2. 再切换至 lossless 若解析无可用直链：本地停播并向服务端回推 isPlaying: false
    api.musicStatePatches.clear();
    nextStreamUrl = '';
    await controller.musicController.updateNeteaseQuality('lossless');
    expect(controller.musicController.isPlaying, isFalse);
    expect(api.musicStatePatches, isNotEmpty);
    expect(api.musicStatePatches.last['isPlaying'], isFalse);
  });

  test('日间与夜间独立色板可持久化保存与恢复', () async {
    final tmpDir = await Directory.systemTemp.createTemp('psyber_theme_prefs_');
    addTearDown(() async {
      if (await tmpDir.exists()) await tmpDir.delete(recursive: true);
    });
    final sessionFile = File('${tmpDir.path}/client_session.json');
    final storage = FileSessionStorage(file: sessionFile);
    await storage.save(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-persist',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );

    final api1 = FakePsyberApiClient();
    final ctrl1 = AppController(api: api1, storage: storage);
    addTearDown(() async {
      await api1.closeStream();
      ctrl1.dispose();
    });
    await ctrl1.initialize();
    ctrl1.setThemeMode(ThemeMode.dark);
    await Future<void>.delayed(const Duration(milliseconds: 80));

    final api2 = FakePsyberApiClient();
    final ctrl2 = AppController(api: api2, storage: FileSessionStorage(file: sessionFile));
    addTearDown(() async {
      await api2.closeStream();
      ctrl2.dispose();
    });
    await ctrl2.initialize();
    expect(ctrl2.themeModeNotifier.value, ThemeMode.dark);
    expect(ctrl2.lightPaletteNotifier.value, PsyberPalette.warmPaper);
    expect(ctrl2.darkPaletteNotifier.value, PsyberPalette.obsidianNight);

    // 历史版本保存的已移除色板名应优雅回退到暖纸日夜双态
    final legacyPrefs = ThemePreferences.fromJson({
      'mode': 'system',
      'lightPalette': 'oldBookPaper',
      'darkPalette': 'shoreDark',
    });
    expect(legacyPrefs.lightPalette, PsyberPalette.warmPaper);
    expect(legacyPrefs.darkPalette, PsyberPalette.obsidianNight);
  });

  testWidgets('流式 express 贴纸与动作在正文到齐后可见并继承至落盘气泡', (tester) async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-expr',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    await controller.initialize();
    await controller.connectAndSync();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    expect(api.streamOpenCount, greaterThanOrEqualTo(1));
    api.emitSse('turn.start', {'turnId': 'turn_expr_1'}, id: '1');
    api.emitSse(
      'turn.expression',
      {
        'turnId': 'turn_expr_1',
        'motion': 'shake',
        'sticker': {'id': 'wave-hi', 'label': '挥手打招呼', 'url': ''},
      },
      id: '2',
    );
    await tester.pump();
    await tester.pump();
    expect(find.text('[贴纸：挥手打招呼]'), findsOneWidget);
    expect(controller.liveMotionForCommittedTurn('turn_expr_1'), 'shake');

    api.emitSse(
      'message.created',
      {
        'message': {
          'id': 'ev_expr_1',
          'seq': 1,
          'sessionId': 'sess_1',
          'turnId': 'turn_expr_1',
          'role': 'assistant',
          'kind': 'chat',
          'content': '摇摇头给你看',
          'metadata': {
            'expressions': [
              {
                'motion': 'shake',
                'sticker': {'id': 'wave-hi', 'label': '挥手打招呼', 'url': ''},
              },
            ],
          },
          'createdAt': 1795046500000,
        },
      },
      id: '3',
    );
    await tester.pumpAndSettle();
    expect(find.text('[贴纸：挥手打招呼]'), findsOneWidget);
    expect(find.text('摇摇头给你看'), findsOneWidget);
    expect(controller.liveMotionForCommittedTurn('turn_expr_1'), isNull);

    // 切离窗口/后台期间新到的动作先保留不丢，切回前台时再补播并消耗
    controller.setAppForeground(false);
    await tester.pump();
    api.emitSse(
      'message.created',
      {
        'message': {
          'id': 'ev_expr_bg',
          'seq': 2,
          'sessionId': 'sess_1',
          'turnId': 'turn_expr_bg',
          'role': 'assistant',
          'kind': 'chat',
          'content': '等你回来再点头',
          'metadata': {
            'expressions': [
              {'motion': 'nod'},
            ],
          },
          'createdAt': 1795046505000,
        },
      },
      id: '4',
    );
    await tester.pump();
    await tester.pump();
    expect(controller.liveMotionForCommittedTurn('turn_expr_bg'), 'nod');

    controller.setAppForeground(true);
    await tester.pumpAndSettle();
    expect(controller.liveMotionForCommittedTurn('turn_expr_bg'), isNull);
  });

  testWidgets('SSE turn.rollover wrapping 展示「正在收拢这段记忆…」，done 后自动收起并更新水位', (
    tester,
  ) async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3721',
        token: 'tok-rollover',
        deviceId: 'dev-rollover',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    await controller.initialize();
    await controller.connectAndSync();

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('rollover_wrapping_banner')), findsNothing);
    expect(find.text('正在收拢这段记忆…'), findsNothing);

    api.emitSse('turn.rollover', {
      'phase': 'wrapping',
      'reason': 'threshold',
      'oldSessionId': 'sess_1',
    }, id: '10');
    await tester.pump();
    await tester.pump();

    expect(find.byKey(const Key('rollover_wrapping_banner')), findsOneWidget);
    expect(find.text('正在收拢这段记忆…'), findsOneWidget);

    api.emitSse('turn.rollover', {
      'phase': 'done',
      'reason': 'threshold',
      'oldSessionId': 'sess_1',
      'newSessionId': 'sess_2',
      'contextUsage': {'usedTokens': 0, 'limitTokens': 150000, 'ratio': 0.0},
    }, id: '11');
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('rollover_wrapping_banner')), findsNothing);
    expect(controller.contextUsageNotifier.value?.usedTokens, 0);
  });

  testWidgets('多步 journalSteps 按步分段渲染、用户贴图与文字气泡分离、桌面端无顶栏', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_u_mix',
          seq: 1,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'chat',
          content: '今天看到这只猫',
          sticker: StickerView(id: 'stk_hi', label: '挥手', url: ''),
          createdAt: 1795046401000,
        ),
        const TimelineItem(
          id: 'ev_a_steps',
          seq: 2,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'chat',
          content: '我也看到了，真可爱。',
          thinking: '第一步思考\n\n第二步思考',
          journalSteps: [
            TurnJournalStep(
              step: 0,
              thinking: '第一步思考',
              summaryTools: [
                ToolSummaryItem(name: 'read', label: '翻开看了一篇记忆', ok: true),
              ],
            ),
            TurnJournalStep(
              step: 1,
              thinking: '第二步思考',
              summaryTools: [
                ToolSummaryItem(name: 'edit', label: '修改了记忆片段', ok: true),
              ],
            ),
          ],
          toolSummary: [
            ToolSummaryItem(name: 'read', label: '翻开看了一篇记忆', ok: true),
            ToolSummaryItem(name: 'edit', label: '修改了记忆片段', ok: true),
          ],
          createdAt: 1795046402000,
        ),
      ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 宽屏桌面端不渲染移动端顶栏（无 MobileFloatingHeader 与中央胶囊）
    expect(find.byType(MobileFloatingHeader), findsNothing);
    expect(find.byKey(const Key('door_threshold_toggle')), findsNothing);
    expect(find.byKey(const Key('desktop_left_sidebar')), findsOneWidget);

    // 2. 用户贴图与文字气泡分离：贴图不在带 userBubble decoration 的文字 Container 内
    final stickerFinder = find.text('[贴纸：挥手]');
    final textFinder = find.text('今天看到这只猫');
    expect(stickerFinder, findsOneWidget);
    expect(textFinder, findsOneWidget);
    final stickerContainer = find
        .ancestor(of: stickerFinder, matching: find.byType(Container))
        .evaluate()
        .where((e) => (e.widget as Container).decoration != null);
    expect(stickerContainer, isEmpty);

    // 3. 展开多步手账弹层：按时间线顺序渲染各步，思考默认折叠并支持手风琴切换
    await tester.tap(find.byKey(const Key('thinking_toggle')));
    await tester.pumpAndSettle();
    expect(find.text('翻开看了一篇记忆'), findsOneWidget);
    expect(find.text('修改了记忆片段'), findsOneWidget);
    expect(find.text('查看思考'), findsNWidgets(2));
    expect(find.text('第一步思考'), findsNothing);
    expect(find.text('第二步思考'), findsNothing);
    expect(
      tester.getTopLeft(find.text('翻开看了一篇记忆')).dy,
      lessThan(tester.getTopLeft(find.text('修改了记忆片段')).dy),
    );

    await tester.tap(find.text('查看思考').first);
    await tester.pumpAndSettle();
    expect(find.text('第一步思考'), findsOneWidget);
    expect(find.text('第二步思考'), findsNothing);

    await tester.tap(find.text('查看思考').first);
    await tester.pumpAndSettle();
    expect(find.text('第二步思考'), findsOneWidget);
    expect(find.text('第一步思考'), findsNothing);
    expect(
      tester.getTopLeft(find.text('翻开看了一篇记忆')).dy,
      lessThan(tester.getTopLeft(find.text('第二步思考')).dy),
    );
  });
  testWidgets('双向门缝纸条：Psyber 纸条默认折起点击拆封，用户纸条显示「压在门缝下」->「看过了」', (tester) async {
    final api = FakePsyberApiClient()
      ..door = const DoorStatus(
        state: DoorState.closed,
        note: '先静一静',
        updatedAt: 1795046400000,
        unreadDoorNotes: 1,
      )
      ..history = [
        const TimelineItem(
          id: 'ev_unote_1',
          seq: 1,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'door_note',
          content: '给你带了热可可放在门口。',
          readByResident: false,
          createdAt: 1795046401000,
        ),
        const TimelineItem(
          id: 'ev_anote_1',
          seq: 2,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'door_note',
          content: '谢谢，我等会儿出来拿。',
          createdAt: 1795046402000,
        ),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 用户纸条未读时显示「压在门缝下」，Psyber 纸条默认折起隐藏正文
    expect(find.text('压在门缝下'), findsOneWidget);
    expect(find.text('门缝里压着一张新纸条 · 轻点拆开'), findsOneWidget);
    expect(find.text('谢谢，我等会儿出来拿。'), findsNothing);

    // 2. 点击拆封 Psyber 纸条后上报并展开正文
    await tester.tap(find.byKey(const Key('door_note_folded_ev_anote_1')));
    await tester.pumpAndSettle();
    expect(api.openedDoorNoteIds, ['ev_anote_1']);
    expect(find.text('谢谢，我等会儿出来拿。'), findsOneWidget);

    // 3. 收到 door_notes.read SSE 后，用户纸条状态变为「看过了」
    api.emitSse('door_notes.read', {'upToId': 'ev_unote_1'});
    await tester.pumpAndSettle();
    expect(find.text('看过了'), findsOneWidget);
    expect(find.text('压在门缝下'), findsNothing);
  });

  testWidgets(
    'Mac 桌面端切后台保持 foreground=false SSE 并触发本地系统通知（跳过 door_note）',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'tok-bg-notify',
          deviceId: 'dev-mac',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final localNotifs = <Map<String, String?>>[];
      final controller = AppController(
        api: api,
        storage: storage,
        localNotifier: ({required String title, required String body, String? id}) async {
          localNotifs.add({'id': id, 'title': title, 'body': body});
        },
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 1. 前台时不弹本地通知
      api.emitSse('message.created', {
        'message': {
          'id': 'ev_fg_1',
          'seq': 1,
          'sessionId': 'sess_1',
          'role': 'assistant',
          'kind': 'chat',
          'content': '前台消息不弹窗',
          'createdAt': 1795046401000,
        },
      });
      await tester.pump();
      expect(localNotifs, isEmpty);

      // 2. 切后台：Mac 桌面端保持 SSE 连接（重新打开一次后台流）
      final prevStreams = api.streamOpenCount;
      controller.onAppPaused();
      await tester.pump();
      expect(controller.isAppForegroundNotifier.value, isFalse);
      expect(api.streamOpenCount, prevStreams + 1);

      // 3. 后台收到普通助手消息、门状态变化、工具审批 -> 均触发本地通知；door_note 保持静默
      api.emitSse('message.created', {
        'message': {
          'id': 'ev_bg_note',
          'seq': 2,
          'sessionId': 'sess_1',
          'role': 'assistant',
          'kind': 'door_note',
          'content': '悄悄塞给你的纸条',
          'createdAt': 1795046402000,
        },
      });
      api.emitSse('message.created', {
        'message': {
          'id': 'ev_bg_chat',
          'seq': 3,
          'sessionId': 'sess_1',
          'role': 'assistant',
          'kind': 'chat',
          'content': '我忙完回来啦',
          'createdAt': 1795046403000,
        },
      });
      api.emitSse('door.updated', {
        'state': 'closed',
        'note': '去泡茶了',
        'updatedAt': 1795046404000,
      });
      api.emitSse('turn.approval_required', {
        'approvalId': 'apr_bg_1',
        'turnId': 'turn_bg_1',
        'toolName': 'mcp.fetch.get',
        'summary': '抓取网页正文',
        'arguments': {'url': 'https://example.com'},
        'expiresAt': 1795046999000,
      });
      await tester.pump();

      expect(localNotifs.length, 3);
      expect(localNotifs[0]['body'], '我忙完回来啦');
      expect(localNotifs[1]['body'], '门关上了：去泡茶了');
      expect(localNotifs[2]['title'], contains('mcp.fetch.get'));

      // 4. 切回前台恢复 foreground=true
      controller.onAppResumed();
      await tester.pumpAndSettle();
      expect(controller.isAppForegroundNotifier.value, isTrue);
      expect(api.streamOpenCount, greaterThan(prevStreams + 1));
    },
  );
  testWidgets(
    '局域网自动发现、粘贴二维码配对、本机桌面端免码连入与设置页展示配对二维码',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      const demoLocalKey = 'local-secret-demo';
      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage();
      final controller = AppController(
        api: api,
        storage: storage,
        lanDiscovery: const _FakeLanDiscoveryService([
          DiscoveredServer(
            instanceId: 'inst-lan-01',
            urls: ['http://lan-peer.local:3721'],
            hostname: 'mac-studio.local',
            version: '0.1.0',
            residentName: 'Psyber',
          ),
        ]),
        localPairHintLoader: () async => const LocalPairHint(
          secret: demoLocalKey,
          baseUrl: 'http://localhost:3721',
          instanceId: 'inst-test-001',
        ),
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      // 1. 本机桌面端启动自动免码连入
      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();
      expect(controller.connectionNotifier.value, ConnectionPhase.connected);
      expect(controller.profileNotifier.value?.deviceId, 'dev-local-mac');

      // 2. 在设置页「工具与设备」打开「配对新设备（扫码 / 配对码）」弹窗展示二维码
      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_toolsDevices')));
      await tester.pumpAndSettle();
      final toolsScroll = find
          .descendant(
            of: find.byKey(const Key('settings_tools_devices_list')),
            matching: find.byType(Scrollable),
          )
          .first;
      await tester.scrollUntilVisible(
        find.byKey(const Key('pair_new_device_qr_button')),
        200,
        scrollable: toolsScroll,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('pair_new_device_qr_button')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byKey(const Key('pair_new_device_qr_dialog')), findsOneWidget);
      expect(find.byKey(const Key('pair_qr_code_view')), findsOneWidget);
      expect(find.text('ABCD-1234'), findsOneWidget);

      // 关掉二维码弹窗并断开连接回到配对页
      Navigator.of(tester.element(find.byKey(const Key('pair_new_device_qr_dialog')))).pop();
      await tester.pump();
      await tester.ensureVisible(find.byKey(const Key('disconnect_device_button')));
      await tester.tap(find.byKey(const Key('disconnect_device_button')));
      await tester.pumpAndSettle();

      // 3. 配对页展示本机免码按钮与局域网自动发现卡片，点击发现项填入地址，并通过粘贴二维码载荷配对
      expect(find.byKey(const Key('local_pair_button')), findsOneWidget);
      expect(find.byKey(const Key('discovered_server_inst-lan-01')), findsOneWidget);
      await tester.tap(find.byKey(const Key('discovered_server_inst-lan-01')));
      await tester.pump();
      expect(find.textContaining('局域网明文 HTTP 连接'), findsOneWidget);

      await tester.ensureVisible(find.byKey(const Key('scan_qr_pair_button')));
      await tester.tap(find.byKey(const Key('scan_qr_pair_button')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const Key('qr_payload_input_field')),
        '{"v":1,"urls":["http://lan-peer.local:3721"],"code":"ABCD-1234"}',
      );
      await tester.tap(find.byKey(const Key('qr_payload_confirm_button')));
      await tester.pumpAndSettle();

      expect(controller.connectionNotifier.value, ConnectionPhase.connected);
      expect(controller.profileNotifier.value?.baseUrl, 'http://lan-peer.local:3721');

      // 4. 验证纯 Dart QrMatrix 编码器生成有效矩阵
      final matrix = QrMatrix.encode('{"v":1,"urls":["http://lan-peer.local:3721"],"code":"ABCD-1234"}');
      expect(matrix.size, greaterThanOrEqualTo(21));
      expect(matrix.isDark(0, 0), isTrue);
    },
  );

  testWidgets(
    '本机桌面端切换新实例时自动免码切入，非本机实例不一致提供一键重新配对',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      const demoLocalKey = 'local-secret-demo';

      // 1. 本机回环地址切到新实例（旧保存 inst-old-001，当前后端 inst-test-001）-> 自动免码切入
      final localApi = FakePsyberApiClient();
      final localStorage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-old',
          instanceId: 'inst-old-001',
          deviceName: 'Mac',
        ),
      );
      final localCtrl = AppController(
        api: localApi,
        storage: localStorage,
        localPairHintLoader: () async => const LocalPairHint(
          secret: demoLocalKey,
          baseUrl: 'http://localhost:3721',
          instanceId: 'inst-test-001',
        ),
      );
      addTearDown(() async {
        await localApi.closeStream();
        localCtrl.dispose();
      });

      await localCtrl.initialize();
      await tester.pumpWidget(PsyberApp(controller: localCtrl));
      await tester.pumpAndSettle();

      expect(localCtrl.connectionNotifier.value, ConnectionPhase.connected);
      expect(localCtrl.profileNotifier.value?.instanceId, 'inst-test-001');
      expect(localCtrl.turnErrorNotifier.value, isNull);

      // 2. 非本机地址出现实例不一致 -> 展示提示并提供「重新配对」一键回到配对页
      final remoteApi = FakePsyberApiClient();
      final remoteStorage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://lan-peer.local:3721',
          token: 'demo-session-value',
          deviceId: 'dev-old',
          instanceId: 'inst-old-001',
          deviceName: 'Mac',
        ),
      );
      final remoteCtrl = AppController(
        api: remoteApi,
        storage: remoteStorage,
        lanDiscovery: const _FakeLanDiscoveryService([]),
        localPairHintLoader: () async => null,
      );
      addTearDown(() async {
        await remoteApi.closeStream();
        remoteCtrl.dispose();
      });

      await remoteCtrl.initialize();
      await tester.pumpWidget(PsyberApp(controller: remoteCtrl));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('mismatch_repair_button')), findsOneWidget);
      await tester.tap(find.byKey(const Key('mismatch_repair_button')));
      await tester.pumpAndSettle();
      expect(remoteCtrl.connectionNotifier.value, ConnectionPhase.unpaired);
      expect(find.byKey(const Key('pair_submit_button')), findsOneWidget);
    },
  );

  test('FileSessionStorage 按 instanceId 缓存多实例凭证且持久化稳定 clientId', () async {
    final tmpDir = await Directory.systemTemp.createTemp('psyber_multi_inst_');
    addTearDown(() async {
      if (await tmpDir.exists()) await tmpDir.delete(recursive: true);
    });
    final storage = FileSessionStorage(file: File('${tmpDir.path}/client_session.json'));

    final cid1 = await storage.loadOrCreateClientId();
    final cid2 = await storage.loadOrCreateClientId();
    expect(cid1, isNotEmpty);
    expect(cid2, cid1);

    const profA = ConnectionProfile(
      baseUrl: 'http://localhost:3721',
      token: 'demo-session-a',
      deviceId: 'dev-a',
      instanceId: 'inst-a',
      deviceName: 'Mac',
    );
    const profB = ConnectionProfile(
      baseUrl: 'http://localhost:3721',
      token: 'demo-session-b',
      deviceId: 'dev-b',
      instanceId: 'inst-b',
      deviceName: 'Mac',
    );
    await storage.save(profA);
    await storage.save(profB);

    expect((await storage.load())?.instanceId, 'inst-b');
    expect((await storage.loadForInstance('inst-a'))?.deviceId, 'dev-a');
    expect((await storage.loadForInstance('inst-b'))?.deviceId, 'dev-b');

    // 重新构造实例验证磁盘持久化与稳定 clientId
    final storage2 = FileSessionStorage(file: File('${tmpDir.path}/client_session.json'));
    expect(await storage2.loadOrCreateClientId(), cid1);
    expect((await storage2.loadForInstance('inst-a'))?.token, 'demo-session-a');
  });

  testWidgets('语音条免提录音发送、转文字编辑与时间线 VoiceTile 渲染', (tester) async {
    final api = FakePsyberApiClient();
    final voice = _FakeVoiceBridge();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      voice.dispose();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(
      PsyberApp(controller: controller, voiceBridge: voice),
    );
    await tester.pumpAndSettle();

    // 1. 轻点麦克风进入免提录音态，实时显示转写预览，点发送直接上传并落入时间线语音气泡
    await tester.tap(find.byKey(const Key('chat_voice_button')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 220));
    expect(find.byKey(const Key('voice_recording_card')), findsOneWidget);
    expect(voice.startCount, 1);
    expect(voice.lastLocale, 'zh-CN');
    expect(find.text('中文'), findsOneWidget);

    // 录音卡片支持一键切换中 / 英识别语言并记忆偏好
    await tester.tap(find.byKey(const Key('voice_locale_toggle')));
    await tester.pump();
    expect(voice.lastLocale, 'en-US');
    expect(controller.voiceLocaleNotifier.value, 'en-US');
    expect(find.text('EN'), findsOneWidget);
    await tester.tap(find.byKey(const Key('voice_locale_toggle')));
    await tester.pump();
    expect(voice.lastLocale, 'zh-CN');

    voice.emitUpdate(
      const VoiceRecordingUpdate(
        transcript: '路上不方便打字，先发条语音',
        durationSec: 4.2,
        level: 0.7,
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));
    expect(find.text('路上不方便打字，先发条语音'), findsOneWidget);

    voice.nextResult = VoiceRecordingResult(
      bytes: Uint8List.fromList([1, 2, 3, 4]),
      durationSec: 4.5,
      transcript: '路上不方便打字，先发条语音',
    );
    await tester.tap(find.byKey(const Key('voice_send_button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('voice_recording_card')), findsNothing);
    expect(api.mediaUploadCount, 1);
    expect(api.sentPayloads.length, 1);
    expect(api.sentPayloads.first['content'], '路上不方便打字，先发条语音');
    expect(api.sentPayloads.first['voiceClip'], isNotNull);
    expect(find.byKey(Key('voice_tile_${'a' * 64}')), findsOneWidget);
    expect(find.text('路上不方便打字，先发条语音'), findsOneWidget);

    // 2. 免提态点「转文字编辑」将转写内容填入输入框而不直接发出
    await tester.tap(find.byKey(const Key('chat_voice_button')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 220));
    voice.nextResult = VoiceRecordingResult(
      bytes: Uint8List.fromList([5, 6, 7]),
      durationSec: 2.0,
      transcript: '顺便买杯热拿铁',
    );
    expect(find.text('转文字'), findsOneWidget);
    await tester.tap(find.byKey(const Key('voice_to_text_button')));
    await tester.pumpAndSettle();

    expect(api.sentPayloads.length, 1);
    final field = tester.widget<TextField>(find.byKey(const Key('chat_input_field')));
    expect(field.controller?.text, '顺便买杯热拿铁');
  });

  testWidgets(
    '设置页「余光感知」采集上限、透明账本抹除与自主条件触发只读展示',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      api.settings = SettingsSnapshot(
        timezone: api.settings.timezone,
        providers: api.settings.providers,
        chatSlot: api.settings.chatSlot,
        circadian: api.settings.circadian,
        residentSchedule: const ResidentScheduleView(
          hasSchedule: true,
          triggers: [
            ResidentTriggerRuleView(
              id: 'trg_home',
              on: 'place.entered',
              note: '回到家后顺口问一句累不累',
              matchValue: '家',
              cooldownMin: 240,
            ),
          ],
        ),
        perception: const PerceptionSettings(),
        desktopNotifyEnabled: true,
        devices: api.settings.devices,
      );
      api.perceptionLedger = const PerceptionLedgerView(
        enabled: true,
        sources: {'desk': true, 'place': true, 'phone': false, 'weather': true},
        snapshot: {
          'desk': {'state': 'active', 'activeStreakMin': 35, 'dominantCategory': 'coding'},
          'place': {'label': '家'},
          'weather': {'locationLabel': '上海', 'conditionLabel': '小雨', 'temperatureC': 18},
        },
        counts: {'desk': 2, 'place': 1, 'phone': 0, 'weather': 1},
        recentEvents: [
          PerceptionLedgerEntryView(
            id: 'pe_1',
            domain: 'place',
            eventType: 'place.entered',
            summary: '到达：家',
            source: 'iphone',
            createdAt: 1795046400000,
          ),
        ],
        triggerCount: 1,
      );

      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 1. 打开设置弹层，先在「作息与通知」确认只读自主条件触发可见
      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_rhythmNotify')));
      await tester.pumpAndSettle();
      expect(find.text('place.entered'), findsOneWidget);
      expect(find.textContaining('回到家后顺口问一句累不累'), findsOneWidget);

      // 2. 切到「余光感知」分组，开启总开关 + 书桌 + 天气并保存城市
      await tester.tap(find.byKey(const Key('settings_nav_perception')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('perception_enabled_switch')), findsOneWidget);
      await tester.tap(find.byKey(const Key('perception_enabled_switch')));
      await tester.pumpAndSettle();
      final p1 = api.settingsPatches.last['perception'] as Map<String, dynamic>;
      expect(p1['enabled'], isTrue);

      await tester.tap(find.byKey(const Key('perception_desk_switch')));
      await tester.pumpAndSettle();
      final p2 = api.settingsPatches.last['perception'] as Map<String, dynamic>;
      expect((p2['desk'] as Map<String, dynamic>)['enabled'], isTrue);

      final perceptionScrollable = find
          .descendant(
            of: find.byKey(const Key('perception_settings_section')),
            matching: find.byType(Scrollable),
          )
          .first;
      await tester.scrollUntilVisible(
        find.byKey(const Key('perception_weather_switch')),
        120,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('perception_weather_switch')));
      await tester.pumpAndSettle();
      await tester.scrollUntilVisible(
        find.byKey(const Key('perception_weather_save_btn')),
        120,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('perception_weather_city_field')), '杭州');
      await tester.tap(find.byKey(const Key('perception_weather_save_btn')));
      await tester.pumpAndSettle();
      final p3 = api.settingsPatches.last['perception'] as Map<String, dynamic>;
      expect((p3['weather'] as Map<String, dynamic>)['enabled'], isTrue);
      expect((p3['weather'] as Map<String, dynamic>)['city'], '杭州');

      // 3. 验证透明感知账本展示当前快照、触发器数量、近期记录，并验证按域抹除
      await tester.scrollUntilVisible(
        find.byKey(const Key('perception_clear_mobile')),
        300,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      expect(find.textContaining('位置：家'), findsOneWidget);
      expect(find.textContaining('到达：家'), findsOneWidget);
      expect(find.textContaining('已设条件触发器 1 条'), findsOneWidget);

      await tester.tap(find.byKey(const Key('perception_clear_mobile')));
      await tester.pumpAndSettle();
      expect(api.clearedPerceptionScopes, ['mobile']);
      expect(find.textContaining('到达：家'), findsNothing);
    },
  );

  testWidgets(
    'Spec 14 Slice 4：窄屏下作息与互动节律卡片无溢出、支持开关/窗口步进/一键清除与模型钳制',
    (tester) async {
      // 1) 模型解析与窗口钳制
      final parsedSettings = PerceptionSettings.fromJson({
        'enabled': true,
        'habit': {'enabled': true, 'workdayWindowDays': 5, 'offdayWindowDays': 120},
      });
      expect(parsedSettings.habitEnabled, isTrue);
      expect(parsedSettings.habitWorkdayWindowDays, 14);
      expect(parsedSettings.habitOffdayWindowDays, 90);
      expect(parsedSettings.activeSourceCount, 1);

      final parsedProfile = HabitProfileSummaryView.tryFromJson({
        'updatedAt': 1795046400000,
        'timeZone': 'Asia/Shanghai',
        'dataBasis': 'desk_and_chat',
        'workday': {
          'bucket': 'workday',
          'windowDays': 21,
          'minSampleDays': 7,
          'sampleDays': 12,
          'confidence': 'medium',
          'activeStartMin': {'rangeLabel': ['08:30', '09:45'], 'iqrMin': 75},
          'activeEndMin': {'rangeLabel': ['22:15', '23:30'], 'iqrMin': 75},
          'peakChatWindows': [
            {'label': '21:00–23:00', 'hitRatio': 0.75},
          ],
        },
        'offday': {
          'bucket': 'offday',
          'windowDays': 56,
          'minSampleDays': 5,
          'sampleDays': 3,
          'confidence': 'insufficient',
          'activeStartMin': null,
          'activeEndMin': null,
          'peakChatWindows': [],
        },
      });
      expect(parsedProfile, isNotNull);
      expect(parsedProfile!.dataBasis, 'desk_and_chat');
      expect(parsedProfile.workday.activeStart?.text, '08:30–09:45');
      expect(parsedProfile.workday.peakChatWindows.first.label, '21:00–23:00');
      expect(parsedProfile.offday.confidence, 'insufficient');

      // 2) 360px 窄屏直接呼出 showSettingsDialog：自动贴底圆角单栏且全页（含习惯卡片与快捷指令标题）零溢出
      tester.view.physicalSize = const Size(360, 780);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      api.settings = SettingsSnapshot(
        timezone: api.settings.timezone,
        providers: api.settings.providers,
        chatSlot: api.settings.chatSlot,
        circadian: api.settings.circadian,
        perception: const PerceptionSettings(
          enabled: true,
          habitEnabled: false,
          habitWorkdayWindowDays: 42,
          habitOffdayWindowDays: 84,
        ),
        desktopNotifyEnabled: true,
        devices: api.settings.devices,
      );
      api.perceptionLedger = PerceptionLedgerView(
        enabled: true,
        sources: const {'habit': true},
        habitProfile: parsedProfile,
        counts: const {'habit': 2},
      );

      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: Builder(
              builder: (ctx) => Center(
                child: TextButton(
                  key: const Key('open_narrow_settings'),
                  onPressed: () => unawaited(
                    showSettingsDialog(
                      ctx,
                      controller: controller,
                      initialSection: SettingsSection.perception,
                    ),
                  ),
                  child: const Text('open'),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.byKey(const Key('open_narrow_settings')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('settings_modal_dialog')), findsOneWidget);
      final dialog = tester.widget<Dialog>(find.byKey(const Key('settings_modal_dialog')));
      expect(dialog.alignment, Alignment.bottomCenter);

      final perceptionScrollable = find
          .descendant(
            of: find.byKey(const Key('perception_settings_section')),
            matching: find.byType(Scrollable),
          )
          .first;

      await tester.scrollUntilVisible(
        find.byKey(const Key('perception_habit_switch')),
        120,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('perception_habit_switch')));
      await tester.pumpAndSettle();
      expect(
        ((api.settingsPatches.last['perception'] as Map)['habit'] as Map)['enabled'],
        isTrue,
      );

      // 步进器对称性：42 -> + -> 45 -> - -> 42
      await tester.scrollUntilVisible(
        find.text('42天'),
        120,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      final incButtons = find.byIcon(Icons.add_circle_outline_rounded);
      final decButtons = find.byIcon(Icons.remove_circle_outline_rounded);
      await tester.tap(incButtons.first);
      await tester.pumpAndSettle();
      expect(find.text('45天'), findsOneWidget);
      await tester.tap(decButtons.first);
      await tester.pumpAndSettle();
      expect(find.text('42天'), findsOneWidget);

      await tester.scrollUntilVisible(
        find.byKey(const Key('perception_habit_profile_card')),
        200,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      expect(find.text('作息与互动节律（统计推算）'), findsOneWidget);
      expect(find.textContaining('08:30–09:45'), findsOneWidget);
      expect(find.textContaining('21:00–23:00'), findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const Key('perception_habit_profile_card')),
          matching: find.byType(Wrap),
        ),
        findsNWidgets(3),
      );

      // 重算进行中禁用外层清空按钮；完成后直接采用接口返回的新画像（无需等额外 GET）；再验证 403 错误展示
      final recomputeCompleter = Completer<HabitProfileSummaryView?>();
      api.onRecomputeHabit = () => recomputeCompleter.future;
      final refreshedProfile = HabitProfileSummaryView.tryFromJson({
        'updatedAt': 1779200000000,
        'timeZone': 'Asia/Shanghai',
        'dataBasis': 'desk_and_chat',
        'workday': {
          'bucket': 'workday',
          'windowDays': 42,
          'minSampleDays': 7,
          'sampleDays': 14,
          'confidence': 'high',
          'activeStartMin': {
            'p25Min': 300,
            'medianMin': 330,
            'p75Min': 360,
            'iqrMin': 60,
            'rangeLabel': ['09:00', '10:00'],
          },
          'activeEndMin': null,
          'peakChatWindows': [
            {
              'startLogicalMin': 1020,
              'endLogicalMin': 1140,
              'label': '21:00–23:00',
              'hitRatio': 0.85,
            },
          ],
        },
        'offday': {
          'bucket': 'offday',
          'windowDays': 84,
          'minSampleDays': 5,
          'sampleDays': 3,
          'confidence': 'insufficient',
          'activeStartMin': null,
          'activeEndMin': null,
          'peakChatWindows': [],
        },
      });
      await tester.tap(find.byKey(const Key('perception_habit_card_recompute_btn')));
      await tester.pump();
      expect(
        tester.widget<OutlinedButton>(find.byKey(const Key('perception_clear_habit'))).onPressed,
        isNull,
      );
      expect(
        tester.widget<OutlinedButton>(find.byKey(const Key('perception_clear_all'))).onPressed,
        isNull,
      );
      recomputeCompleter.complete(refreshedProfile);
      await tester.pumpAndSettle();
      expect(api.recomputeHabitCalls, 1);
      expect(find.textContaining('09:00–10:00'), findsOneWidget);

      api.onRecomputeHabit = () async => throw const ApiException(
        statusCode: 403,
        code: 'SOURCE_DISABLED',
        message: '作息与互动节律基线（habit）未开启',
      );
      await tester.tap(find.byKey(const Key('perception_habit_card_recompute_btn')));
      await tester.pumpAndSettle();
      expect(api.recomputeHabitCalls, 2);
      await tester.scrollUntilVisible(
        find.text('作息与互动节律基线（habit）未开启'),
        -120,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      expect(find.text('作息与互动节律基线（habit）未开启'), findsOneWidget);

      await tester.scrollUntilVisible(
        find.byKey(const Key('perception_habit_card_clear_btn')),
        120,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('perception_habit_card_clear_btn')));
      await tester.pumpAndSettle();
      expect(api.clearedPerceptionScopes, ['habit']);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    '放映伴看展示自动拉起状态并在工具与设备设置中支持编辑采集命令',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient()
        ..cinemaBridgeInfo = const CinemaBridgeInfo(
          bridgeUrl: 'http://127.0.0.1:18765',
          configured: true,
          reachable: false,
          autoStart: true,
          canAutoStart: true,
          error: 'ECONNREFUSED',
        )
        ..cinemaStartBridgeOverride = const CinemaBridgeInfo(
          bridgeUrl: 'http://127.0.0.1:18765',
          configured: true,
          reachable: false,
          autoStart: true,
          canAutoStart: true,
          relaySegmentsCount: 2,
          error: '自动拉起伴看采集服务失败（退出码 1）：ModuleNotFoundError: cowatch',
        );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 1. 打开常用活动浮层：内置/自动模式默认不展示「自动拉起」徽章与冗余副标题，直接呈现「开始一起看」入口
      await tester.tap(find.byKey(const Key('right_drawer_button')));
      await tester.pumpAndSettle();
      expect(find.text('自动拉起'), findsNothing);
      expect(find.byKey(const Key('start_activity_button')), findsOneWidget);

      // 点击「开始一起看」且自启失败：保留弹窗并展示服务端返回的精确 bridge.error，绝不被重新探测的 ECONNREFUSED 覆盖
      final probesBeforeStart = api.cinemaBridgeProbeCount;
      await tester.tap(find.byKey(const Key('start_activity_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('activity_popover_card')), findsOneWidget);
      expect(find.textContaining('ModuleNotFoundError: cowatch'), findsOneWidget);
      expect(find.textContaining('已暂存 2 段前情'), findsOneWidget);
      expect(api.cinemaBridgeProbeCount, probesBeforeStart);

      // 弹窗内直接切换「看剧时允许主动搭话」
      await tester.tap(find.byKey(const Key('cinema_card_proactive_switch')));
      await tester.pumpAndSettle();
      expect(
        (api.settingsPatches.last['cinema'] as Map<String, dynamic>)['proactiveCommentEnabled'],
        isTrue,
      );

      // 回归 #4：SSE 推送 activity.updated 将 relaySegmentsCount 归零后，即使 bridge 仍是旧快照 2，界面也应立刻清除「已暂存 2 段前情」
      final curAct = controller.activeActivityNotifier.value!;
      controller.activeActivityNotifier.value = ActivitySessionView(
        id: curAct.id,
        slug: curAct.slug,
        title: curAct.title,
        topicHint: curAct.topicHint,
        status: curAct.status,
        startedAt: curAct.startedAt,
        lastHeartbeatAt: curAct.lastHeartbeatAt,
        metadata: const <String, dynamic>{'relaySegmentsCount': 0},
      );
      await tester.pumpAndSettle();
      expect(find.textContaining('已暂存 2 段前情'), findsNothing);

      Navigator.of(tester.element(find.byKey(const Key('activity_popover_card')))).pop();
      await tester.pumpAndSettle();

      // 2. 打开设置 -> 工具与设备，默认仅展示核心开关，高级设置折叠
      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_toolsDevices')));
      await tester.pumpAndSettle();
      final toolsScrollable = find
          .descendant(
            of: find.byKey(const Key('settings_tools_devices_list')),
            matching: find.byType(Scrollable),
          )
          .first;
      await tester.scrollUntilVisible(
        find.byKey(const Key('cinema_advanced_toggle')),
        200,
        scrollable: toolsScrollable,
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('cinema_settings_section')), findsOneWidget);
      expect(find.byKey(const Key('cinema_stop_on_end_switch')), findsNothing);
      expect(find.byKey(const Key('cinema_edit_config_button')), findsNothing);

      await tester.ensureVisible(find.byKey(const Key('cinema_relay_enabled_switch')));
      await tester.tap(find.byKey(const Key('cinema_relay_enabled_switch')));
      await tester.pumpAndSettle();
      expect((api.settingsPatches.last['cinema'] as Map<String, dynamic>)['relayEnabled'], isFalse);

      await tester.ensureVisible(find.byKey(const Key('cinema_proactive_comment_switch')));
      await tester.tap(find.byKey(const Key('cinema_proactive_comment_switch')));
      await tester.pumpAndSettle();
      expect(
        (api.settingsPatches.last['cinema'] as Map<String, dynamic>)['proactiveCommentEnabled'],
        isFalse,
      );

      // 展开高级设置并切换到「外部服务」，再编辑采集命令与桥接地址
      await tester.ensureVisible(find.byKey(const Key('cinema_advanced_toggle')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('cinema_advanced_toggle')));
      await tester.pumpAndSettle();
      await tester.drag(toolsScrollable, const Offset(0, -240));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('cinema_mode_builtin')), findsOneWidget);
      expect(find.byKey(const Key('cinema_mode_external')), findsOneWidget);

      await tester.ensureVisible(find.byKey(const Key('cinema_mode_external')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('cinema_mode_external')));
      await tester.pumpAndSettle();

      await tester.scrollUntilVisible(
        find.byKey(const Key('cinema_edit_config_button')),
        200,
        scrollable: toolsScrollable,
      );
      await tester.pumpAndSettle();

      final probesBeforeSwitch = api.cinemaBridgeProbeCount;
      await tester.ensureVisible(find.byKey(const Key('cinema_stop_on_end_switch')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('cinema_stop_on_end_switch')));
      await tester.pumpAndSettle();
      expect((api.settingsPatches.last['cinema'] as Map<String, dynamic>)['stopOnEnd'], isFalse);
      expect(api.cinemaBridgeProbeCount, greaterThan(probesBeforeSwitch));

      await tester.ensureVisible(find.byKey(const Key('cinema_edit_config_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('cinema_edit_config_button')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('cinema_command_field')), '.venv/bin/python');
      await tester.enterText(
        find.byKey(const Key('cinema_args_field')),
        '-u -m cowatch.cli serve',
      );
      await tester.enterText(
        find.byKey(const Key('cinema_cwd_field')),
        '~/workspace/screen-share',
      );
      await tester.enterText(find.byKey(const Key('cinema_relay_threshold_field')), '65');
      await tester.enterText(find.byKey(const Key('cinema_proactive_cooldown_field')), '8');
      await tester.tap(find.byKey(const Key('cinema_save_config_button')));
      await tester.pumpAndSettle();

      final savedCinema = api.settingsPatches.last['cinema'] as Map<String, dynamic>;
      expect(savedCinema['command'], '.venv/bin/python');
      expect(savedCinema['args'], ['-u', '-m', 'cowatch.cli', 'serve']);
      expect(savedCinema['cwd'], '~/workspace/screen-share');
      expect(savedCinema['relayThreshold'], 65);
      expect(savedCinema['proactiveCooldownMin'], 8);

      // 切回「内置（推荐）」后恢复默认内置参数并隐藏外部配置项
      await tester.ensureVisible(find.byKey(const Key('cinema_mode_builtin')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('cinema_mode_builtin')));
      await tester.pumpAndSettle();
      final builtinCinema = api.settingsPatches.last['cinema'] as Map<String, dynamic>;
      expect(builtinCinema['command'], 'cowatch');
      expect(builtinCinema['args'], ['serve']);
      expect(builtinCinema['cwd'], '');
      expect(builtinCinema['bridgeUrl'], 'http://127.0.0.1:18765');
      expect(find.byKey(const Key('cinema_edit_config_button')), findsNothing);
    },
  );

  testWidgets('伴看观影卡：SSE 挂入微缩胶囊、点击展开时间轴与原始注入文本、支持连发沿用与离线降级提示', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_cine_1',
          seq: 1,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'chat',
          activity: 'cinema',
          content: '这段反转太绝了',
          createdAt: 1795046401000,
        ),
        const TimelineItem(
          id: 'ev_cine_2',
          seq: 2,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'chat',
          activity: 'cinema',
          content: '哈哈哈哈',
          cinemaSnapshot: CinemaTurnSnapshot(
            sessionId: 'act_1',
            title: '测试悬疑剧',
            progress: '12:04 / 45:00',
            bridgeConnected: true,
            reusedGrid: true,
            capturedAt: 1795046402000,
          ),
          createdAt: 1795046402000,
        ),
        const TimelineItem(
          id: 'ev_cine_3',
          seq: 3,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'chat',
          activity: 'cinema',
          content: '怎么卡住了',
          cinemaSnapshot: CinemaTurnSnapshot(
            sessionId: 'act_1',
            title: '测试悬疑剧',
            progress: '12:04 / 45:00',
            bridgeConnected: false,
            bridgeNote: '本地伴看采集服务当前不可达（ECONNREFUSED）',
            capturedAt: 1795046403000,
          ),
          createdAt: 1795046403000,
        ),
      ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 初始尚未收到第一条消息的观影快照；第二条显示连发沿用胶囊；第三条显示离线提示
    expect(find.byKey(const Key('cinema_snapshot_card_ev_cine_1')), findsNothing);
    expect(find.byKey(const Key('cinema_snapshot_reused_ev_cine_2')), findsOneWidget);
    expect(find.text('沿用 12:04 画面'), findsOneWidget);
    expect(find.byKey(const Key('cinema_snapshot_card_ev_cine_3')), findsOneWidget);
    expect(find.text('采集未连通 · 仅同步进度'), findsOneWidget);

    // 2. 通过 SSE message.updated (action=cinema_snapshot) 异步挂载第一条消息的观影卡
    api.emitSse('message.updated', {
      'action': 'cinema_snapshot',
      'messageId': 'ev_cine_1',
      'message': {
        'id': 'ev_cine_1',
        'seq': 1,
        'sessionId': 'sess_1',
        'role': 'user',
        'kind': 'chat',
        'activity': 'cinema',
        'content': '这段反转太绝了',
        'createdAt': 1795046401000,
        'cinemaSnapshot': {
          'sessionId': 'act_1',
          'title': '测试悬疑剧',
          'episodeTitle': '测试悬疑剧 第4集',
          'progress': '12:03 / 45:00',
          'contentMode': 'drama',
          'bridgeConnected': true,
          'charactersCount': 2,
          'subtitlesCount': 2,
          'sceneTextsCount': 1,
          'weavedTimeline': [
            '📍 画面 #1 (12:00)',
            '[12:01] 「钥匙一直在你手里。」',
            '[12:02] [📜] 「三年前的案卷」',
          ],
          'rawPromptBlock': '<video_cowatch_context>\n原始注入调试文本\n</video_cowatch_context>',
          'capturedAt': 1795046401500,
        },
      },
    });
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('cinema_snapshot_card_ev_cine_1')), findsOneWidget);
    expect(find.text('12:03 · 测试悬疑剧'), findsOneWidget);
    expect(find.text('2 条台词 · 1 条字卡'), findsOneWidget);

    // 3. 点击观影卡打开详情弹窗，查看时间轴台词并展开原始注入文本
    await tester.tap(find.byKey(const Key('cinema_snapshot_card_ev_cine_1')));
    await tester.pumpAndSettle();
    expect(find.text('本轮伴看所见'), findsOneWidget);
    expect(find.text('测试悬疑剧 第4集'), findsOneWidget);
    expect(find.text('已带入 2 位角色'), findsOneWidget);
    expect(find.text('[12:01] 「钥匙一直在你手里。」'), findsOneWidget);
    expect(find.byKey(const Key('cinema_snapshot_raw_content')), findsNothing);

    await tester.tap(find.byKey(const Key('cinema_snapshot_raw_toggle')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('cinema_snapshot_raw_content')), findsOneWidget);
    expect(find.textContaining('原始注入调试文本'), findsOneWidget);
  });

  testWidgets(
    '设置页模型服务商支持 ChatGPT / OpenRouter 官方白名单 OAuth 授权与断开',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_modelProviders')));
      await tester.pumpAndSettle();

      // 1. 添加服务商弹窗展示两家官方合规 OAuth 入口
      await tester.tap(find.byKey(const Key('add_provider_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('add_provider_oauth_openai')), findsOneWidget);
      expect(find.byKey(const Key('add_provider_oauth_openrouter')), findsOneWidget);

      // 2. 点击 ChatGPT 账号登录，通过手动粘贴回调完成授权并自动更新服务商状态
      await tester.tap(find.byKey(const Key('add_provider_oauth_openai')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      expect(find.byKey(const Key('oauth_login_dialog')), findsOneWidget);
      expect(find.byKey(const Key('oauth_open_browser_button')), findsOneWidget);

      await tester.enterText(
        find.byKey(const Key('oauth_manual_code_field')),
        'fixture-callback-input',
      );
      await tester.tap(find.byKey(const Key('oauth_manual_submit_button')));
      await tester.pump(const Duration(milliseconds: 1100));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('oauth_login_dialog')), findsNothing);
      expect(find.text('已通过官方账号授权（自动续期）'), findsOneWidget);
      expect(find.byKey(const Key('provider_oauth_disconnect_openai')), findsOneWidget);

      // 3. 点击断开授权，状态立即回退为已断开
      await tester.tap(find.byKey(const Key('provider_oauth_disconnect_openai')));
      await tester.pumpAndSettle();
      expect(api.disconnectedOAuthProviders, ['openai']);
      expect(find.text('官方账号授权已断开'), findsOneWidget);
    },
  );

  testWidgets(
    '添加服务商轻两步弹窗支持分组挑卡与 Google Vertex AI（Express Key + 高级 ADC 配置）',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_modelProviders')));
      await tester.pumpAndSettle();

      // Step 1: 展示三组分栏卡片（OAuth 2 张 + 官方 4 张 + 自定义兼容 1 张）
      await tester.tap(find.byKey(const Key('add_provider_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('add_provider_oauth_openai')), findsOneWidget);
      expect(find.byKey(const Key('add_provider_oauth_openrouter')), findsOneWidget);
      expect(find.byKey(const Key('add_provider_preset_anthropic')), findsOneWidget);
      expect(find.byKey(const Key('add_provider_preset_google')), findsOneWidget);
      expect(find.byKey(const Key('add_provider_preset_google_vertex')), findsOneWidget);
      expect(find.byKey(const Key('add_provider_preset_openai_compat')), findsOneWidget);

      // Step 2: 选择 Google Vertex AI，默认折叠高级项；填写 Express Key 并展开高级填 GCP Project/Location
      await tester.tap(find.byKey(const Key('add_provider_preset_google_vertex')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('add_provider_back_button')), findsOneWidget);
      expect(find.byKey(const Key('add_provider_vertex_project_field')), findsNothing);

      await tester.enterText(find.byKey(const Key('add_provider_api_key_field')), 'AQ.demo-express');
      await tester.enterText(find.byKey(const Key('add_provider_model_field')), 'gemini-2.5-flash');
      await tester.tap(find.byKey(const Key('add_provider_advanced_toggle')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('add_provider_vertex_project_field')), findsOneWidget);
      await tester.enterText(find.byKey(const Key('add_provider_vertex_project_field')), 'demo-gcp-proj');
      await tester.enterText(find.byKey(const Key('add_provider_vertex_location_field')), 'global');
      await tester.tap(find.byKey(const Key('add_provider_save_button')));
      await tester.pumpAndSettle();

      // 保存后自动选中新建的 vertex 服务商并回显 google-vertex 详情与 GCP 字段
      expect(find.byKey(const Key('provider_item_vertex')), findsOneWidget);
      expect(find.text('google-vertex'), findsOneWidget);
      expect(find.byKey(const Key('provider_vertex_project_vertex')), findsOneWidget);
      final lastLlm = api.settingsPatches.last['llm'] as Map<String, dynamic>;
      final savedVertex = (lastLlm['providers'] as Map<String, dynamic>)['vertex'] as Map<String, dynamic>;
      expect(savedVertex['kind'], 'google-vertex');
      expect(savedVertex['vertexProject'], 'demo-gcp-proj');
      expect(savedVertex['vertexLocation'], 'global');
    },
  );

  test('HealthInfo 解析 memoryMcpEnabled 且 AppController 响应 memory_mcp.updated SSE', () async {
    final healthOn = HealthInfo.fromJson(const <String, dynamic>{
      'ok': true,
      'version': '0.1.0',
      'instanceId': 'inst-1',
      'serverTimeMs': 1795046400000,
      'memoryMcpEnabled': true,
    });
    expect(healthOn.memoryMcpEnabled, isTrue);

    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();
    expect(controller.memoryMcpActiveNotifier.value, isFalse);

    api.emitSse('memory_mcp.updated', <String, dynamic>{
      'enabled': true,
      'accessMode': 'read_write',
    });
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(controller.memoryMcpActiveNotifier.value, isTrue);

    api.emitSse('memory_mcp.updated', <String, dynamic>{
      'enabled': false,
      'accessMode': 'read_write',
    });
    await Future<void>.delayed(const Duration(milliseconds: 20));
    expect(controller.memoryMcpActiveNotifier.value, isFalse);
  });

  testWidgets(
    'Mem-mcp 设置开关与权限配置、聊天页出差互斥横幅及一键关闭',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final parsed = SettingsSnapshot.fromJson(const <String, dynamic>{
        'memoryMcp': <String, dynamic>{
          'enabled': true,
          'accessMode': 'read_write',
          'allowRemote': true,
          'protectCoreFiles': false,
          'maxOutputChars': 12000,
          'disabledTools': <String>['memory_delete'],
          'replayToolsEnabled': true,
          'tokens': <Map<String, dynamic>>[
            <String, dynamic>{
              'id': 'tok-1',
              'name': 'Claude Desktop',
              'accessMode': 'read_only',
              'createdAt': 1795046400000,
            },
          ],
        },
      });
      expect(parsed.memoryMcp.enabled, isTrue);
      expect(parsed.memoryMcp.isReadWrite, isTrue);
      expect(parsed.memoryMcp.allowRemote, isTrue);
      expect(parsed.memoryMcp.protectCoreFiles, isFalse);
      expect(parsed.memoryMcp.replayToolsEnabled, isTrue);
      expect(parsed.memoryMcp.tokens.length, 1);
      expect(parsed.memoryMcp.tokens.first.name, 'Claude Desktop');

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('memory_mcp_active_banner')), findsNothing);

      // 1. 打开设置 -> MCP 扩展，开启 Mem-mcp 开关并切换读写权限与高级选项
      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_mcpExtensions')));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('memory_mcp_settings_card')), findsOneWidget);
      expect(find.byKey(const Key('memory_mcp_enabled_switch')), findsOneWidget);

      await tester.tap(find.byKey(const Key('memory_mcp_enabled_switch')));
      await tester.pumpAndSettle();
      expect(
        api.settingsPatches.last,
        <String, dynamic>{
          'memoryMcp': <String, dynamic>{'enabled': true},
        },
      );
      expect(controller.memoryMcpActiveNotifier.value, isTrue);

      await tester.tap(find.byKey(const Key('memory_mcp_mode_read_write')));
      await tester.pumpAndSettle();
      expect(
        api.settingsPatches.last,
        <String, dynamic>{
          'memoryMcp': <String, dynamic>{'accessMode': 'read_write'},
        },
      );
      expect(controller.settingsNotifier.value?.memoryMcp.isReadWrite, isTrue);

      await tester.tap(find.byKey(const Key('memory_mcp_advanced_toggle')));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.byKey(const Key('memory_mcp_allow_remote_switch')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('memory_mcp_allow_remote_switch')));
      await tester.pumpAndSettle();
      expect(
        api.settingsPatches.last,
        <String, dynamic>{
          'memoryMcp': <String, dynamic>{'allowRemote': true},
        },
      );

      // 2. 关闭设置弹窗后，聊天页顶部控制区展示 Mem-mcp 出差互斥横幅，点「关闭」立即退出
      await tester.tap(find.byKey(const Key('close_settings_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('memory_mcp_active_banner')), findsOneWidget);

      await tester.tap(find.byKey(const Key('memory_mcp_quick_disable_button')));
      await tester.pumpAndSettle();
      expect(
        api.settingsPatches.last,
        <String, dynamic>{
          'memoryMcp': <String, dynamic>{'enabled': false},
        },
      );
      expect(controller.memoryMcpActiveNotifier.value, isFalse);
      expect(find.byKey(const Key('memory_mcp_active_banner')), findsNothing);
    },
  );

  testWidgets('贴纸面板「常用」栏按用户频次排序且隔离 Psyber 计数，原分类保持固定顺序', (tester) async {
    final api = FakePsyberApiClient()
      ..stickers = const [
        StickerView(id: 'hi', label: '嗨', url: '', pack: '日常', useCount: 20, userUseCount: 0),
        StickerView(
          id: 'comfort',
          label: '抱抱',
          url: '',
          pack: '日常',
          useCount: 3,
          userUseCount: 2,
          userLastUsedAt: 1000,
        ),
        StickerView(
          id: 'laugh',
          label: '哈哈笑死',
          url: '',
          pack: '情绪',
          useCount: 5,
          userUseCount: 5,
          userLastUsedAt: 2000,
        ),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('open_stickers_button')));
    await tester.pumpAndSettle();

    // 「全部」页展示常用栏：仅包含用户用过的贴纸（不含仅 Psyber 用过的 hi），且 laugh(5) 排在 comfort(2) 之前
    expect(find.byKey(const Key('sticker_frequent_section')), findsOneWidget);
    expect(find.byKey(const Key('sticker_frequent_option_laugh')), findsOneWidget);
    expect(find.byKey(const Key('sticker_frequent_option_comfort')), findsOneWidget);
    expect(find.byKey(const Key('sticker_frequent_option_hi')), findsNothing);
    final laughX = tester.getTopLeft(find.byKey(const Key('sticker_frequent_option_laugh'))).dx;
    final comfortX = tester.getTopLeft(find.byKey(const Key('sticker_frequent_option_comfort'))).dx;
    expect(laughX, lessThan(comfortX));

    // 下方「全部贴纸」保持目录原序（hi 在 comfort 之前）
    final hiMainX = tester.getTopLeft(find.byKey(const Key('sticker_option_hi'))).dx;
    final comfortMainX = tester.getTopLeft(find.byKey(const Key('sticker_option_comfort'))).dx;
    expect(hiMainX, lessThan(comfortMainX));

    // 切到具体分类包时隐藏「常用」栏，只显示该包内固定顺序
    await tester.tap(find.widgetWithText(ChoiceChip, '日常'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('sticker_frequent_section')), findsNothing);
    expect(find.byKey(const Key('sticker_option_hi')), findsOneWidget);
    expect(find.byKey(const Key('sticker_option_comfort')), findsOneWidget);
    expect(find.byKey(const Key('sticker_option_laugh')), findsNothing);
  });

  testWidgets('助手消息按 blocks 有序穿插贴纸与文字，短时具身表达展示浅色拟人提示', (tester) async {
    final api = FakePsyberApiClient()
      ..history = [
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_blocks_1',
          'seq': 1,
          'sessionId': 'sess_1',
          'turnId': 'turn_blocks_1',
          'role': 'assistant',
          'kind': 'chat',
          'content': '先抱抱你\n\n别太累了',
          'createdAt': 1795046400000,
          'blocks': [
            {'type': 'text', 'text': '先抱抱你'},
            {'type': 'sticker', 'id': 'comfort', 'label': '抱抱', 'url': ''},
            {'type': 'text', 'text': '别太累了'},
          ],
          'expressions': [
            {
              'haptic': 'light',
              'atmosphere': {'tone': 'warm', 'intensity': 'subtle', 'durationSec': 15},
            },
          ],
        }),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 落盘消息展示浅色具身提示 + 按 text -> sticker -> text 顺序排列
    expect(find.byKey(const Key('expression_cue_ev_blocks_1')), findsOneWidget);
    expect(find.text('轻轻碰了碰屏幕 · 空气变暖了一会儿'), findsOneWidget);
    final firstY = tester.getTopLeft(find.text('先抱抱你')).dy;
    final stickerY = tester.getTopLeft(find.text('[贴纸：抱抱]')).dy;
    final secondY = tester.getTopLeft(find.text('别太累了')).dy;
    expect(firstY, lessThan(stickerY));
    expect(stickerY, lessThan(secondY));

    // 流式阶段：仅收到空白分片时保持「正在回复…」占位；发贴纸后不覆盖早先的 express motion
    api.emitSse('turn.start', {'turnId': 'turn_live_1', 'mode': 'chat'});
    api.emitSse('turn.text', {'turnId': 'turn_live_1', 'delta': '   \n'});
    await tester.pump();
    expect(find.byKey(const Key('streaming_replying_placeholder')), findsOneWidget);

    api.emitSse('turn.expression', {'turnId': 'turn_live_1', 'motion': 'nod'});
    api.emitSse('turn.text', {'turnId': 'turn_live_1', 'delta': '第一段话'});
    api.emitSse('turn.expression', {
      'turnId': 'turn_live_1',
      'sticker': {'id': 'laugh', 'label': '哈哈笑死', 'url': ''},
    });
    api.emitSse('turn.text', {'turnId': 'turn_live_1', 'delta': '第二段话'});
    await tester.pump();

    expect(find.byKey(const Key('streaming_expression_cue')), findsOneWidget);
    expect(find.text('点了点头'), findsOneWidget);
    final streamingMotion = tester.widget<MotionBubbleWrapper>(
      find.ancestor(
        of: find.byKey(const Key('streaming_bubble')),
        matching: find.byType(MotionBubbleWrapper),
      ),
    );
    expect(streamingMotion.motion, 'nod');
    final live1Y = tester.getTopLeft(find.text('第一段话')).dy;
    final liveStickerY = tester.getTopLeft(find.text('[贴纸：哈哈笑死]')).dy;
    final live2Y = tester.getTopLeft(find.text('第二段话')).dy;
    expect(live1Y, lessThan(liveStickerY));
    expect(liveStickerY, lessThan(live2Y));
  });

  testWidgets(
    'resident_status.updated 实时刷新左上角个签气泡，mood.updated 与 avatar.updated 渲染为系统提示',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient()
        ..door = const DoorStatus(
          state: DoorState.open,
          note: '旧门牌便签',
          moodText: '旧门牌便签',
          moodUpdatedAt: 1795046700000,
          updatedAt: 1795046700000,
          unreadDoorNotes: 0,
        );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 初始从 /door 快照加载已有门牌个签
      expect(
        find.descendant(
          of: find.byKey(const Key('dual_status_card')),
          matching: find.text('旧门牌便签'),
        ),
        findsOneWidget,
      );

      // SSE resident_status.updated 实时刷新双人状态卡中的 Psyber 个签气泡
      api.emitSse('resident_status.updated', {
        'moodText': '刚泡了杯乌龙茶',
        'updatedAt': 1795046800000,
      });
      await tester.pump();
      expect(
        find.descendant(
          of: find.byKey(const Key('dual_status_card')),
          matching: find.text('刚泡了杯乌龙茶'),
        ),
        findsOneWidget,
      );

      // 清空个签后即使 door.note 仍为旧值，也应直接回退为安静占位而不回落旧 door.note
      api.emitSse('resident_status.updated', {
        'moodText': null,
        'updatedAt': 1795046805000,
      });
      await tester.pump();
      expect(find.text('在屋里安静待着…'), findsOneWidget);
      expect(find.text('旧门牌便签'), findsNothing);

      // 重连 refreshSnapshot 应按服务端最新 moodUpdatedAt 同步并覆盖个签
      api.door = const DoorStatus(
        state: DoorState.open,
        note: '断网期间换的签名',
        moodText: '断网期间换的签名',
        moodUpdatedAt: 1795046900000,
        updatedAt: 1795046700000,
        unreadDoorNotes: 0,
      );
      await controller.refreshSnapshot();
      await tester.pump();
      expect(
        find.descendant(
          of: find.byKey(const Key('dual_status_card')),
          matching: find.text('断网期间换的签名'),
        ),
        findsOneWidget,
      );

      // mood.updated 与 avatar.updated 均识别为系统提示并展示在时间线
      api.emitSse('message.created', {
        'message': {
          'id': 'ev_mood_1',
          'seq': 1,
          'sessionId': 'sess_1',
          'role': 'system',
          'kind': 'mood.updated',
          'content': '把个签改成了「刚泡了杯乌龙茶」',
          'createdAt': 1795046801000,
        },
      });
      api.emitSse('message.created', {
        'message': {
          'id': 'ev_avatar_1',
          'seq': 2,
          'sessionId': 'sess_1',
          'role': 'system',
          'kind': 'avatar.updated',
          'content': '换了一个新头像',
          'createdAt': 1795046802000,
        },
      });
      await tester.pumpAndSettle();

      expect(controller.timelineNotifier.value[0].isSystemNotice, isTrue);
      expect(controller.timelineNotifier.value[1].isSystemNotice, isTrue);
      expect(find.text('把个签改成了「刚泡了杯乌龙茶」'), findsOneWidget);
      expect(find.text('换了一个新头像'), findsOneWidget);
    },
  );

  test(
    'Spec 08 Slice 2：ClientPerceptionReporter 本地脱敏、inCall、音乐暂停 2 分钟防抖、时区与前后台在场感',
    () async {
      final api = FakePsyberApiClient();
      const profile = ConnectionProfile(
        baseUrl: 'https://remote.example.com',
        token: 'tok-s08',
        instanceId: 'inst-s08',
        deviceId: 'dev-mac-1',
        deviceName: 'MacBook Pro',
      );
      var settings = const PerceptionSettings(
        enabled: true,
        deskEnabled: true,
        musicEnabled: true,
        musicIncludeTrackInfo: true,
        ambientEnabled: true,
        presenceEnabled: true,
      );
      var sendAppName = false;
      var now = DateTime.utc(2026, 12, 1, 10, 0, 0);
      final bridge = _FakePerceptionBridge(
        nextSample: const NativeDesktopPerceptionSample(
          idleSec: 2,
          locked: false,
          appName: 'Cursor',
          inCall: true,
          music: NativeMusicSample(
            state: 'playing',
            title: '夜曲',
            artist: '测试歌手',
            source: 'apple_music',
            updatedAtMs: 1000,
          ),
          timezone: 'Asia/Tokyo',
        ),
      );

      final reporter = ClientPerceptionReporter(
        api: api,
        bridge: bridge,
        getProfile: () => profile,
        getSettings: () => settings,
        getSendAppName: () => sendAppName,
        getClientId: () async => 'cid_mac_01',
        now: () => now,
      );
      addTearDown(reporter.dispose);

      // 1) 默认本地脱敏：只发 category='coding'，不发 appName；同时上报 music，桌面端不再上报系统时区
      await reporter.pollOnce();
      final desk1 = api.reportedPerceptions.firstWhere((e) => e['sensor'] == 'desk');
      expect(desk1['category'], 'coding');
      expect(desk1.containsKey('appName'), isFalse);
      expect(desk1['inCall'], isTrue);
      expect(desk1['devicePlatform'], 'macos');

      final music1 = api.reportedPerceptions.firstWhere((e) => e['sensor'] == 'music');
      expect(music1['value'], 'playing');
      expect(music1['title'], '夜曲');
      expect(music1['artist'], '测试歌手');

      expect(api.reportedPerceptions.where((e) => e['sensor'] == 'timezone'), isEmpty);

      // 2) 音乐暂停 1 分钟不刷 stopped；满 2 分钟才报 stopped；桌面端持续不报系统 timezone
      api.reportedPerceptions.clear();
      bridge.nextSample = const NativeDesktopPerceptionSample(
        idleSec: 5,
        locked: false,
        appName: 'Obsidian',
        inCall: false,
        music: NativeMusicSample(state: 'paused', source: 'apple_music', updatedAtMs: 2000),
        timezone: 'Asia/Tokyo',
      );
      now = now.add(const Duration(minutes: 1));
      await reporter.pollOnce();
      expect(api.reportedPerceptions.where((e) => e['sensor'] == 'music'), isEmpty);
      expect(api.reportedPerceptions.where((e) => e['sensor'] == 'timezone'), isEmpty);

      // 再推进 2 分钟：满防抖窗后报 stopped
      api.reportedPerceptions.clear();
      now = now.add(const Duration(minutes: 2));
      await reporter.pollOnce();
      final musicStop = api.reportedPerceptions.firstWhere((e) => e['sensor'] == 'music');
      expect(musicStop['value'], 'stopped');

      // 3) 关闭 musicIncludeTrackInfo + 开启 sendAppName，验证本地剥离歌名且桌面带 appName
      api.reportedPerceptions.clear();
      sendAppName = true;
      settings = const PerceptionSettings(
        enabled: true,
        deskEnabled: true,
        musicEnabled: true,
        musicIncludeTrackInfo: false,
        ambientEnabled: true,
        presenceEnabled: true,
      );
      bridge.nextSample = const NativeDesktopPerceptionSample(
        idleSec: 0,
        locked: false,
        appName: 'Obsidian',
        music: NativeMusicSample(
          state: 'playing',
          title: '私密歌单',
          artist: '歌手',
          source: 'spotify',
          updatedAtMs: 3000,
        ),
      );
      await reporter.pollOnce();
      final desk2 = api.reportedPerceptions.firstWhere((e) => e['sensor'] == 'desk');
      expect(desk2['appName'], 'Obsidian');
      expect(desk2['category'], 'writing');
      final music2 = api.reportedPerceptions.firstWhere((e) => e['sensor'] == 'music');
      expect(music2['value'], 'playing');
      expect(music2.containsKey('title'), isFalse);

      // 4) 前后台切换同步 presence（同态去重）
      api.reportedPerceptions.clear();
      await reporter.onForegroundChanged(false);
      await reporter.onForegroundChanged(false);
      await reporter.onForegroundChanged(true);
      final presences = api.reportedPerceptions.where((e) => e['sensor'] == 'presence').toList();
      expect(presences.map((e) => e['value']).toList(), ['background', 'active']);

      // 5) 持续播放超过 60m 保活续报（防止服务端 2h 过期）；stop() 清空去重缓存后可重新上报
      api.reportedPerceptions.clear();
      now = now.add(const Duration(minutes: 61));
      await reporter.pollOnce();
      expect(
        api.reportedPerceptions.where((e) => e['sensor'] == 'music' && e['value'] == 'playing').length,
        1,
      );

      api.reportedPerceptions.clear();
      reporter.stop();
      reporter.syncConfiguration();
      await Future<void>.delayed(Duration.zero);
      expect(
        api.reportedPerceptions.any((e) => e['sensor'] == 'presence' && e['value'] == 'active'),
        isTrue,
      );

      // 6) 单域上报异常隔离：desk 失败不阻断同轮 music 上报（桌面端不报系统 timezone）
      final partialFailApi = _DeskFailPerceptionApiClient();
      final partialBridge = _FakePerceptionBridge(
        nextSample: const NativeDesktopPerceptionSample(
          idleSec: 0,
          locked: false,
          appName: 'Xcode',
          timezone: 'Asia/Tokyo',
          music: NativeMusicSample(
            state: 'playing',
            title: '夜曲',
            artist: '周杰伦',
            source: 'apple_music',
            updatedAtMs: 5000,
          ),
        ),
      );
      final partialReporter = ClientPerceptionReporter(
        api: partialFailApi,
        bridge: partialBridge,
        getProfile: () => profile,
        getSettings: () => const PerceptionSettings(
          enabled: true,
          deskEnabled: true,
          musicEnabled: true,
          ambientEnabled: true,
        ),
        getSendAppName: () => false,
        getClientId: () async => 'cid_test_02',
      );
      await partialReporter.pollOnce();
      expect(
        partialFailApi.reportedPerceptions.any((e) => e['sensor'] == 'music' && e['value'] == 'playing'),
        isTrue,
      );
      expect(
        partialFailApi.reportedPerceptions.where((e) => e['sensor'] == 'timezone'),
        isEmpty,
      );
      partialReporter.dispose();
    },
  );

  testWidgets(
    'Spec 08 Slice 3：iOS 本地语义地理围栏 UI 标记/删除、凭据同步与登出清空',
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
    (tester) async {
      tester.view.physicalSize = const Size(430, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient()
        ..settings = const SettingsSnapshot(
          timezone: 'Asia/Shanghai',
          perception: PerceptionSettings(
            enabled: true,
            placeEnabled: true,
            ambientEnabled: true,
          ),
        );
      final bridge = _FakePerceptionBridge(
        iosGeofenceSupported: true,
        desktopSamplingSupported: false,
        platform: 'ios',
        nextSample: const NativeDesktopPerceptionSample(
          idleSec: 0,
          locked: false,
          timezone: 'Asia/Singapore',
        ),
      );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'https://remote.example.com',
          backupUrls: <String>['http://192.168.1.88:3721', 'http://100.88.1.2:3721'],
          token: 'tok-ios-1',
          instanceId: 'inst-test-001',
          deviceId: 'dev-ios-1',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(
        api: api,
        storage: storage,
        perceptionBridge: bridge,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 1) 加载设置后，自动将已配对凭据、备选地址和开关同步给 iOS 原生（含 AppIntent 与地理围栏）
      expect(bridge.syncedIosConfigs, isNotEmpty);
      expect(bridge.syncedIosConfigs.last['baseUrl'], 'https://remote.example.com');
      expect(
        bridge.syncedIosConfigs.last['backupUrls'],
        <String>['http://192.168.1.88:3721', 'http://100.88.1.2:3721'],
      );
      expect(bridge.syncedIosConfigs.last['token'], 'tok-ios-1');
      expect(bridge.syncedIosConfigs.last['placeEnabled'], isTrue);
      expect(
        api.reportedPerceptions.any((e) => e['sensor'] == 'timezone' && e['value'] == 'Asia/Singapore'),
        isTrue,
      );

      // 2) 打开设置页 -> 余光感知，在手机本地地理围栏卡中点「把此处设为「家」」并验证删除
      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('余光感知'));
      await tester.tap(find.text('余光感知'));
      await tester.pumpAndSettle();

      final perceptionScrollable = find
          .descendant(
            of: find.byKey(const Key('perception_settings_section')),
            matching: find.byType(Scrollable),
          )
          .first;
      await tester.scrollUntilVisible(
        find.byKey(const Key('ios_geofence_mark_home')),
        120,
        scrollable: perceptionScrollable,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('ios_geofence_mark_home')));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('ios_geofence_chip_home')), findsOneWidget);
      expect(find.textContaining('在家 · 半径 150m'), findsOneWidget);

      // 删除该地理围栏
      final deleteIcon = find.descendant(
        of: find.byKey(const Key('ios_geofence_chip_home')),
        matching: find.byType(Icon),
      );
      await tester.tap(deleteIcon);
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('ios_geofence_chip_home')), findsNothing);

      // 3) 登出时必须清空 iOS 原生 Keychain 凭据与备选地址
      await controller.disconnect(notifyServer: false);
      await tester.pumpAndSettle();
      expect(bridge.syncedIosConfigs.last['baseUrl'], isNull);
      expect(bridge.syncedIosConfigs.last['backupUrls'], isEmpty);
      expect(bridge.syncedIosConfigs.last['token'], isNull);
      expect(bridge.syncedIosConfigs.last['placeEnabled'], isFalse);
    },
  );

  testWidgets(
    'Spec 08 Slice 5：LRC 时间轴解析、启动不自动出声、Agent SSE 切歌唤醒原生播放器与迷你胶囊控制',
    (tester) async {
      final parsedLrc = parseLrc('[00:01.50]夜空真美\n[00:05.00]慢慢听完这首歌');
      expect(parsedLrc.length, 2);
      expect(activeLrcIndex(parsedLrc, 2.0), 0);
      expect(activeLrcIndex(parsedLrc, 6.0), 1);

      final api = FakePsyberApiClient();
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        localTrackCount: 1,
        neteaseAuth: NeteaseAuthStatusView(
          enabled: true,
          isLoggedIn: true,
          nickname: '测试听众',
          userId: 1001,
        ),
        state: MusicPlaybackStateView(
          soundTrackMode: 'music',
          isPlaying: true,
          emitter: 'agent',
          updatedAt: 1000,
          currentTrack: MusicTrackView(
            id: 'local:night.mp3',
            source: 'local',
            externalId: 'night.mp3',
            title: '夜晚的雨',
            artist: 'Psyber 采样',
            streamUrl: '/api/v1/music/local/local%3Anight.mp3/stream',
            lrcText: '[00:00.00]窗外雨声细碎',
            durationSec: 180,
          ),
        ),
      );
      final bridge = _FakeMusicBridge();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3100',
          token: 'tok-music-1',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(
        api: api,
        storage: storage,
        lanDiscovery: const _FakeLanDiscoveryService(<DiscoveredServer>[]),
        musicBridge: bridge,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 启动仅水合元信息，严禁未经操作或历史状态直接出声；且不再挂载悬浮迷你胶囊
      expect(bridge.playCalls, isEmpty);
      expect(controller.musicController.isPlaying, isFalse);
      expect(find.byKey(const Key('music_mini_capsule')), findsNothing);
      expect(find.byKey(const Key('turntable_nav_playing_dot')), findsNothing);

      // Agent 实时下发切歌 SSE（emitter = agent）
      api.emitSse('music.updated', {
        'state': {
          'soundTrackMode': 'music',
          'activeNoiseTrack': 'rain',
          'isPlaying': true,
          'emitter': 'agent',
          'updatedAt': 2000,
          'positionSec': 0,
          'durationSec': 210,
          'currentTrack': {
            'id': 'netease:123',
            'source': 'netease',
            'externalId': '123',
            'title': '海浪与微光',
            'artist': '测试歌手',
            'coverUrl': 'https://example.com/wave-cover.jpg',
            'durationSec': 210,
            'streamUrl': 'https://example.com/wave.mp3',
            'lrcText': '[00:00.00]第一句歌词\n[00:10.00]第二句歌词',
          },
          'queue': const <Object>[],
        },
      });
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));

      expect(bridge.playCalls.length, 1);
      expect(bridge.playCalls.last['url'], 'https://example.com/wave.mp3');
      expect(bridge.playCalls.last['coverUrl'], 'https://example.com/wave-cover.jpg');
      // 外链网易云音乐绝不附带 Psyber Bearer Token
      expect(bridge.playCalls.last['token'], isNull);
      // 左侧边栏唱片机项点亮在播微点
      expect(find.byKey(const Key('turntable_nav_playing_dot')), findsOneWidget);

      // 切到唱片机空间查看实时歌名、歌词、红心与暂停
      await tester.tap(find.byKey(const Key('open_turntable_entry')));
      await tester.pumpAndSettle();
      expect(find.text('海浪与微光'), findsAtLeastNWidgets(1));
      expect(find.text('第一句歌词'), findsOneWidget);

      // 模拟原生端进度推进到第 11 秒，验证歌词实时滚行
      bridge.emitNative({'type': 'progress', 'positionSec': 11.0, 'durationSec': 210.0});
      await tester.pump();
      expect(find.text('第二句歌词'), findsOneWidget);

      // 点红心 + 点暂停
      await tester.tap(find.byKey(const Key('turntable_like_btn')));
      await tester.pump();
      expect(api.musicLikeIds, contains('netease:123'));

      await tester.tap(find.byKey(const Key('turntable_play_pause_btn')));
      await tester.pump();
      expect(bridge.pauseCount, greaterThanOrEqualTo(1));
      expect(api.musicStatePatches.last['isPlaying'], isFalse);

      await controller.disconnect(notifyServer: false);
      await tester.pump();
    },
  );

  testWidgets(
    'Spec 13 Phase 1：一体化唱片机切换白噪音、网易云搜歌播放与内联扫码登录闭环',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        localTrackCount: 0,
        neteaseAuth: NeteaseAuthStatusView(enabled: true, isLoggedIn: false),
      );
      api.musicSearchResults = const [
        MusicTrackView(
          id: 'netease:8801',
          source: 'netease',
          externalId: '8801',
          title: '月光奏鸣曲',
          artist: '贝多芬',
          durationSec: 240,
          coverUrl: 'https://example.com/moon.jpg',
          streamUrl: 'https://example.com/moon.mp3',
          lrcText: '[00:00.00]月色落在窗台',
        ),
      ];
      final bridge = _FakeMusicBridge();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3100',
          token: 'tok-music',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(
        api: api,
        storage: storage,
        lanDiscovery: const _FakeLanDiscoveryService(<DiscoveredServer>[]),
        musicBridge: bridge,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 从左侧边栏唱片机入口直接进入一体化播放器
      await tester.tap(find.byKey(const Key('music_drawer_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('turntable_space_page')), findsOneWidget);

      // 1) 「我的网易云」未登录时内联展示扫码登录卡，完成 801 -> 803 轮询
      expect(find.byKey(const Key('music_inline_qr_card')), findsOneWidget);
      await tester.tap(find.byKey(const Key('music_qr_login_btn')));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 2600));
      await tester.pump(const Duration(milliseconds: 2600));
      await tester.pump();
      expect(controller.musicController.overview.neteaseAuth.isLoggedIn, isTrue);
      expect(find.text('测试听众'), findsAtLeastNWidgets(1));

      // 2) 切到「发现与漫游」开启环境白噪音
      await tester.tap(find.byKey(const Key('turntable_tab_1')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('music_noise_chip_rain')));
      await tester.pump();
      expect(bridge.noiseCalls, contains('rain'));
      expect(api.musicStatePatches.last['soundTrackMode'], 'noise');

      // 3) 切到「搜索」搜网易云单曲并点播（验证透传 coverUrl 给原生控播）
      await tester.tap(find.byKey(const Key('turntable_tab_2')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('music_search_input')), '月光');
      await tester.tap(find.byKey(const Key('music_search_submit')));
      await tester.pumpAndSettle();
      expect(find.text('月光奏鸣曲'), findsOneWidget);

      await tester.tap(find.text('月光奏鸣曲'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(bridge.playCalls.last['url'], 'https://example.com/moon.mp3');
      expect(bridge.playCalls.last['coverUrl'], 'https://example.com/moon.jpg');

      await controller.disconnect(notifyServer: false);
      await tester.pump();
    },
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
  );

  testWidgets(
    'Spec 08 Slice 5 审查回归：togglePlay 失败不报 true、快速切歌防乱序覆盖、灵动岛安全区避让、心动模式跳过 local:all、无歌词不重置进度与搜歌错误提示',
    (tester) async {
      final api = FakePsyberApiClient();
      api.musicOverview = const MusicOverviewView(
        enabled: true,
        localTrackCount: 1,
        neteaseAuth: NeteaseAuthStatusView(
          enabled: true,
          isLoggedIn: true,
          nickname: '测试听众',
          userId: 1001,
        ),
        state: MusicPlaybackStateView(
          soundTrackMode: 'music',
          isPlaying: false,
          currentTrack: MusicTrackView(
            id: 'netease:vip1',
            source: 'netease',
            externalId: 'vip1',
            title: 'VIP 试听受限曲',
            artist: '测试歌手',
            lrcText: '',
          ),
        ),
      );
      api.musicPlaylists = const [
        MusicPlaylistSummaryView(
          id: 'local:all',
          source: 'local',
          externalId: 'all',
          name: '本地曲库',
          trackCount: 1,
        ),
        MusicPlaylistSummaryView(
          id: 'netease:9001',
          source: 'netease',
          externalId: '9001',
          name: '红心歌单',
          trackCount: 12,
        ),
      ];
      api.musicRecommendTracks = const [
        MusicTrackView(
          id: 'netease:heart1',
          source: 'netease',
          externalId: 'heart1',
          title: '心动推荐曲',
          artist: '测试乐队',
          streamUrl: 'https://example.com/heart1.mp3',
          lrcText: '',
        ),
      ];

      final slowCompleter = Completer<MusicTrackView>();
      api.musicParseOverride = (trackId) async {
        if (trackId == 'netease:vip1') {
          return const MusicTrackView(
            id: 'netease:vip1',
            source: 'netease',
            externalId: 'vip1',
            title: 'VIP 试听受限曲',
            artist: '测试歌手',
            streamUrl: '',
            lrcText: '',
          );
        }
        if (trackId == 'netease:slowA') {
          return slowCompleter.future;
        }
        return MusicTrackView(
          id: trackId,
          source: 'netease',
          externalId: trackId,
          title: '快速后点曲 B',
          artist: '测试歌手',
          streamUrl: 'https://example.com/fastB.mp3',
          lrcText: '',
        );
      };

      final bridge = _FakeMusicBridge();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3100',
          token: 'tok-review',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(
        api: api,
        storage: storage,
        lanDiscovery: const _FakeLanDiscoveryService(<DiscoveredServer>[]),
        musicBridge: bridge,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await controller.musicController.loadInitialState();

      // 1) togglePlay() 解析无音源失败时，必须上报 isPlaying: false 而非 true
      await controller.musicController.togglePlay();
      expect(controller.musicController.isPlaying, isFalse);
      expect(api.musicStatePatches.last['isPlaying'], isFalse);

      // 2) 连续快速切歌：慢返回的曲目 A 晚到时不得覆盖后点的曲目 B
      final slowFuture = controller.musicController.playTrack(
        const MusicTrackView(
          id: 'netease:slowA',
          source: 'netease',
          externalId: 'slowA',
          title: '慢曲 A',
          artist: '歌手 A',
        ),
      );
      await controller.musicController.playTrack(
        const MusicTrackView(
          id: 'netease:fastB',
          source: 'netease',
          externalId: 'fastB',
          title: '快速后点曲 B',
          artist: '测试歌手',
        ),
      );
      slowCompleter.complete(
        const MusicTrackView(
          id: 'netease:slowA',
          source: 'netease',
          externalId: 'slowA',
          title: '慢曲 A',
          artist: '歌手 A',
          streamUrl: 'https://example.com/slowA.mp3',
          lrcText: '',
        ),
      );
      await slowFuture;
      expect(controller.musicController.state.currentTrack?.id, 'netease:fastB');
      expect(bridge.playCalls.last['url'], 'https://example.com/fastB.mp3');

      // 3) 纯音乐（lrcText == ''）收到 SSE 时不得把本端进度重置回服务端旧值
      bridge.emitNative({'type': 'progress', 'positionSec': 42.5, 'durationSec': 200.0});
      await controller.musicController.handleSseState(
        const MusicPlaybackStateView(
          soundTrackMode: 'music',
          isPlaying: true,
          emitter: 'client',
          updatedAt: 5000,
          positionSec: 5.0,
          durationSec: 200.0,
          currentTrack: MusicTrackView(
            id: 'netease:fastB',
            source: 'netease',
            externalId: 'fastB',
            title: '快速后点曲 B',
            artist: '测试歌手',
            streamUrl: 'https://example.com/fastB.mp3',
            lrcText: '',
          ),
        ),
      );
      expect(controller.musicController.positionSec, 42.5);

      // 4) 带灵动岛的 iPhone（顶部安全区 59pt）：不再渲染悬浮胶囊，切进唱片机页无溢出且跳过 local:all
      tester.view.physicalSize = const Size(393, 852);
      tester.view.devicePixelRatio = 1.0;
      tester.view.padding = const FakeViewPadding(top: 59, bottom: 34);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      addTearDown(tester.view.resetPadding);

      api.musicPlaylistTracks = const {
        'netease:9001': [
          MusicTrackView(
            id: 'netease:fastB',
            source: 'netease',
            externalId: 'fastB',
            title: '快速后点曲 B',
            artist: '测试歌手',
            streamUrl: 'https://example.com/fastB.mp3',
            lrcText: '',
          ),
        ],
      };

      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 50));
      expect(find.byKey(const Key('music_mini_capsule')), findsNothing);

      // 切换到唱片机空间
      controller.requestNavigateToSpace('turntable');
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('turntable_space_page')), findsOneWidget);
      // 歌单网格仅显示网易云歌单，彻底隐藏 local:all
      expect(find.byKey(const Key('music_playlist_card_local:all')), findsNothing);
      expect(find.byKey(const Key('music_playlist_card_netease:9001')), findsOneWidget);

      // 搜歌报错展示可见
      await tester.tap(find.byKey(const Key('turntable_tab_2')));
      await tester.pumpAndSettle();
      api.musicSearchError = '网易云接口限流';
      await tester.enterText(find.byKey(const Key('music_search_input')), '测试');
      await tester.tap(find.byKey(const Key('music_search_submit')));
      await tester.pumpAndSettle();
      expect(find.textContaining('网易云接口限流'), findsOneWidget);

      await controller.disconnect(notifyServer: false);
      await tester.pump();
    },
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
  );

  testWidgets('Spec 06 设置页周期脉冲唤醒门控三态开关与快捷参数自动保存', (tester) async {
    tester.view.physicalSize = const Size(1280, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final parsed = SettingsSnapshot.fromJson({
      'pulse': {
        'mode': 'shadow',
        'intervalMin': 15,
        'minCooldownMin': 60,
        'threshold': 0.75,
        'timeoutMs': 4000,
        'logEnabled': true,
      },
    });
    expect(parsed.pulse.mode, 'shadow');
    expect(parsed.pulse.intervalMin, 15);
    expect(parsed.pulse.minCooldownMin, 60);
    expect(parsed.pulse.threshold, 0.75);

    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3100',
        token: 'tok-pulse',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 打开设置 -> 作息与通知
    await tester.tap(find.byKey(const Key('settings_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('作息与通知'));
    await tester.pumpAndSettle();

    // 默认 off，参数快捷项折叠
    expect(find.byKey(const Key('pulse_mode_off')), findsOneWidget);
    expect(find.byKey(const Key('pulse_mode_shadow')), findsOneWidget);
    expect(find.byKey(const Key('pulse_mode_active')), findsOneWidget);
    expect(find.byKey(const Key('pulse_interval_15')), findsNothing);

    // 切到影子观察 -> 立即下发 PATCH 并展开参数行
    await tester.tap(find.byKey(const Key('pulse_mode_shadow')));
    await tester.pumpAndSettle();
    expect(api.settingsPatches.last['pulse'], {
      'mode': 'shadow',
      'intervalMin': 30,
      'minCooldownMin': 120,
      'threshold': 0.65,
    });
    expect(find.byKey(const Key('pulse_interval_15')), findsOneWidget);

    // 调巡检间隔与放行门槛，再切到正式开启
    await tester.tap(find.byKey(const Key('pulse_interval_15')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('pulse_threshold_0.75')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('pulse_mode_active')));
    await tester.pumpAndSettle();

    expect(api.settingsPatches.last['pulse'], {
      'mode': 'active',
      'intervalMin': 15,
      'minCooldownMin': 120,
      'threshold': 0.75,
    });
  });

  testWidgets('伴看角色变更待确认提案（确认 / 编辑改名 / 认错了）与当轮剧情摘要展示', (tester) async {
    tester.view.physicalSize = const Size(1280, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final now = DateTime.now().millisecondsSinceEpoch;
    final api = FakePsyberApiClient()
      ..history = [
        TimelineItem(
          id: 'u-cinema-1',
          seq: 1,
          sessionId: 'sess-cinema-1',
          role: 'user',
          kind: 'chat',
          content: '哈哈他这反应太好笑了',
          createdAt: now,
          cinemaSnapshot: CinemaTurnSnapshot(
            sessionId: 'act-1',
            title: '长夜迷案',
            progress: '05:12 / 45:00',
            bridgeConnected: true,
            subtitlesCount: 2,
            capturedAt: now,
          ),
          cinemaDigest: '林探长推门撞见男主慌忙把信塞进袖口。',
          cinemaDigestStatus: 'done',
        ),
      ];
    api.activeActivity = ActivitySessionView(
      id: 'act-1',
      slug: 'cinema',
      title: '长夜迷案',
      topicHint: '长夜迷案',
      status: 'active',
      startedAt: now,
      lastHeartbeatAt: now,
      metadata: const {'progress': '05:12 / 45:00', 'bridgeConnected': true},
    );
    api.cinemaProposals = const [
      CinemaCharacterProposal(
        id: 'prop-1',
        kind: 'create',
        drama: '长夜迷案',
        name: '红衣神秘女',
        visualTraits: '红风衣、长发',
        sourceProgress: '05:10',
      ),
      CinemaCharacterProposal(
        id: 'prop-2',
        kind: 'update_still',
        drama: '长夜迷案',
        name: '林探长',
        sourceProgress: '05:12',
      ),
    ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:4310',
        token: 'tok-cinema',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    await controller.initialize();

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 观影快照弹窗展示本轮剧情摘要（且支持打开状态下实时响应 SSE 更新）
    await tester.tap(find.byKey(const Key('cinema_snapshot_card_u-cinema-1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('cinema_snapshot_detail_digest')), findsOneWidget);
    expect(find.textContaining('林探长推门撞见男主慌忙把信塞进袖口'), findsOneWidget);
    api.emitSse(
      'message.updated',
      <String, dynamic>{
        'action': 'cinema_digest',
        'messageId': 'u-cinema-1',
        'message': <String, dynamic>{
          'id': 'u-cinema-1',
          'seq': 1,
          'sessionId': 'sess-cinema-1',
          'role': 'user',
          'kind': 'chat',
          'content': '哈哈他这反应太好笑了',
          'createdAt': now,
          'cinemaSnapshot': <String, dynamic>{
            'sessionId': 'act-1',
            'title': '长夜迷案',
            'progress': '05:12 / 45:00',
            'bridgeConnected': true,
            'subtitlesCount': 2,
            'capturedAt': now,
          },
          'cinemaDigest': '林探长步步紧逼，男主强装镇定把信压在桌下。',
          'cinemaDigestStatus': 'done',
        },
      },
      id: 'ev-digest-live',
    );
    await tester.pumpAndSettle();
    expect(find.textContaining('林探长步步紧逼，男主强装镇定把信压在桌下'), findsOneWidget);
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();

    // 1b. 观影胶囊旁摘要状态小图标：done 状态轻点直接查看「本轮剧情摘要」弹窗并可点「重新生成」切到 pending
    expect(find.byKey(const Key('cinema_digest_status_done_u-cinema-1')), findsOneWidget);
    await tester.tap(find.byKey(const Key('cinema_digest_status_done_u-cinema-1')));
    await tester.pumpAndSettle();
    expect(find.text('本轮剧情摘要'), findsOneWidget);
    expect(find.textContaining('林探长步步紧逼，男主强装镇定把信压在桌下'), findsOneWidget);
    await tester.tap(find.byKey(const Key('cinema_digest_dialog_retry_u-cinema-1')));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 250));
    expect(api.retriedCinemaDigestIds, ['u-cinema-1']);
    expect(find.byKey(const Key('cinema_digest_status_pending_u-cinema-1')), findsOneWidget);

    // 模拟摘要失败 → 展示 failed 图标，轻点重新生成后再切回 done（消除无限转圈动画）
    api.emitSse(
      'message.updated',
      <String, dynamic>{
        'action': 'cinema_digest',
        'messageId': 'u-cinema-1',
        'message': <String, dynamic>{
          'id': 'u-cinema-1',
          'seq': 1,
          'sessionId': 'sess-cinema-1',
          'role': 'user',
          'kind': 'chat',
          'content': '哈哈他这反应太好笑了',
          'createdAt': now,
          'cinemaSnapshot': <String, dynamic>{
            'sessionId': 'act-1',
            'title': '长夜迷案',
            'progress': '05:12 / 45:00',
            'bridgeConnected': true,
            'subtitlesCount': 2,
            'capturedAt': now,
          },
          'cinemaDigestStatus': 'failed',
        },
      },
      id: 'ev-digest-failed',
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('cinema_digest_status_failed_u-cinema-1')), findsOneWidget);
    await tester.tap(find.byKey(const Key('cinema_digest_status_failed_u-cinema-1')));
    await tester.pump();
    expect(api.retriedCinemaDigestIds, ['u-cinema-1', 'u-cinema-1']);
    api.emitSse(
      'message.updated',
      <String, dynamic>{
        'action': 'cinema_digest',
        'messageId': 'u-cinema-1',
        'message': <String, dynamic>{
          'id': 'u-cinema-1',
          'seq': 1,
          'sessionId': 'sess-cinema-1',
          'role': 'user',
          'kind': 'chat',
          'content': '哈哈他这反应太好笑了',
          'createdAt': now,
          'cinemaSnapshot': <String, dynamic>{
            'sessionId': 'act-1',
            'title': '长夜迷案',
            'progress': '05:12 / 45:00',
            'bridgeConnected': true,
            'subtitlesCount': 2,
            'capturedAt': now,
          },
          'cinemaDigest': '林探长步步紧逼，男主强装镇定把信压在桌下。',
          'cinemaDigestStatus': 'done',
        },
      },
      id: 'ev-digest-done-2',
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('cinema_digest_status_done_u-cinema-1')), findsOneWidget);

    // 2. 伴看横幅出现「2 个角色待确认」按钮，点开弹窗进行「编辑后确认」与「认错了」
    expect(find.byKey(const Key('cinema_banner_proposals_button')), findsOneWidget);
    expect(find.text('2 个角色待确认'), findsOneWidget);
    await tester.tap(find.byKey(const Key('cinema_banner_proposals_button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('cinema_proposal_card_prop-1')), findsOneWidget);
    expect(find.byKey(const Key('cinema_proposal_card_prop-2')), findsOneWidget);
    expect(find.text('《长夜迷案》'), findsNWidgets(2));

    // 点击编辑改名为「沈微」并保存确认
    await tester.tap(find.byKey(const Key('cinema_proposal_edit_prop-1')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('cinema_proposal_edit_name_prop-1')), '沈微');
    await tester.tap(find.byKey(const Key('cinema_proposal_edit_submit_prop-1')));
    await tester.pumpAndSettle();

    expect(api.decidedCinemaProposals.first['action'], 'edit_and_approve');
    expect(api.decidedCinemaProposals.first['name'], '沈微');
    expect(find.byKey(const Key('cinema_proposal_card_prop-1')), findsNothing);

    // 对第二条提案点「认错了」丢弃
    await tester.tap(find.byKey(const Key('cinema_proposal_reject_prop-2')));
    await tester.pumpAndSettle();

    expect(api.decidedCinemaProposals.last['id'], 'prop-2');
    expect(api.decidedCinemaProposals.last['action'], 'reject');
    expect(find.text('当前没有待确认的角色变更。'), findsOneWidget);
  });

  testWidgets('换 Wi-Fi 局域网 IP 失效（502）时：直连绕代理判别 + 桌面端自动回落 127.0.0.1 + 局域网发现自动追回同 instanceId', (tester) async {
    // 1. 本机与局域网私网强制直连判别
    expect(isDirectLocalOrLanHost('127.0.0.1'), isTrue);
    expect(isDirectLocalOrLanHost('localhost'), isTrue);
    expect(isDirectLocalOrLanHost('::1'), isTrue);
    expect(isDirectLocalOrLanHost('192.168.31.88'), isTrue);
    expect(isDirectLocalOrLanHost('10.0.0.12'), isTrue);
    expect(isDirectLocalOrLanHost('172.16.4.9'), isTrue);
    expect(isDirectLocalOrLanHost('100.88.1.2'), isTrue);
    expect(isDirectLocalOrLanHost('my-mac.local'), isTrue);
        expect(isDirectLocalOrLanHost('fe80::1'), isTrue);
    expect(isDirectLocalOrLanHost('fc00::1'), isTrue);
    expect(isDirectLocalOrLanHost('fd12:3456::1'), isTrue);
    expect(isDirectLocalOrLanHost('fc.example.com'), isFalse);
    expect(isDirectLocalOrLanHost('fd-home.mydomain.com'), isFalse);

    final fullStale = ConnectionProfile(
      baseUrl: 'http://192.168.1.10:3721',
      token: 'demo-token',
      deviceId: 'dev-m',
      instanceId: 'inst-m',
      deviceName: 'Mac',
      backupUrls: List<String>.generate(8, (i) => 'http://192.168.1.${20 + i}:3721'),
    );
    final mergedFresh = fullStale.withMergedBackupUrls(const <String>[
      'http://100.88.12.34:3721',
      'http://192.168.2.99:3721',
    ]);
    expect(mergedFresh.backupUrls.length, 8);
    expect(mergedFresh.backupUrls[0], 'http://100.88.12.34:3721');
    expect(mergedFresh.backupUrls[1], 'http://192.168.2.99:3721');
    expect(isDirectLocalOrLanHost('api.openai.com'), isFalse);
    expect(isDirectLocalOrLanHost('8.8.8.8'), isFalse);

    // 2. macOS 桌面端：旧 Wi-Fi 局域网 IP 返回 502 时，自动探测 127.0.0.1:3721 校验同 instanceId 并无缝自愈
    final apiDesktop = FakePsyberApiClient()
      ..checkHealthHandler = (String url) async {
        if (url.contains('192.168.1.23')) {
          throw const ApiException(statusCode: 502, code: 'HTTP_502', message: '请求失败（HTTP 502）');
        }
        if (url == 'http://127.0.0.1:3721') {
          return const HealthInfo(
            ok: true,
            version: '0.1.0',
            instanceId: 'inst-test-001',
            serverTimeMs: 1795046400000,
          );
        }
        throw const ApiException(statusCode: 503, code: 'UNREACHABLE', message: 'unreachable');
      };
    final storageDesktop = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://192.168.1.23:3721',
        token: 'tok-wifi-mac',
        deviceId: 'dev-mac-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final desktopCtrl = AppController(
      api: apiDesktop,
      storage: storageDesktop,
      lanDiscovery: const _FakeLanDiscoveryService(<DiscoveredServer>[]),
      localPairHintLoader: () async => null,
    );
    addTearDown(() async {
      await apiDesktop.closeStream();
      desktopCtrl.dispose();
    });
    await desktopCtrl.initialize();
    await desktopCtrl.connectAndSync();

    expect(desktopCtrl.connectionNotifier.value, ConnectionPhase.connected);
    expect(desktopCtrl.profileNotifier.value?.baseUrl, 'http://127.0.0.1:3721');
    expect((await storageDesktop.load())?.baseUrl, 'http://127.0.0.1:3721');

    // 3. 仅局域网可达（无 127.0.0.1）：通过 UDP 自动发现追回同 instanceId 的新局域网 IP，且绝不切到异实例
    final apiLan = FakePsyberApiClient()
      ..checkHealthHandler = (String url) async {
        if (url == 'http://192.168.31.88:3721') {
          return const HealthInfo(
            ok: true,
            version: '0.1.0',
            instanceId: 'inst-test-001',
            serverTimeMs: 1795046400000,
          );
        }
        throw const ApiException(statusCode: 502, code: 'HTTP_502', message: '请求失败（HTTP 502）');
      };
    final storageLan = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://192.168.1.23:3721',
        token: 'tok-wifi-lan',
        deviceId: 'dev-lan-1',
        instanceId: 'inst-test-001',
        deviceName: 'iPhone',
      ),
    );
    final lanCtrl = AppController(
      api: apiLan,
      storage: storageLan,
      lanDiscovery: const _FakeLanDiscoveryService(<DiscoveredServer>[
        DiscoveredServer(
          instanceId: 'inst-other-999',
          urls: <String>['http://192.168.31.99:3721'],
          hostname: 'OtherMac',
          version: '0.1.0',
        ),
        DiscoveredServer(
          instanceId: 'inst-test-001',
          urls: <String>['http://192.168.31.88:3721'],
          hostname: 'MyMac',
          version: '0.1.0',
        ),
      ]),
      localPairHintLoader: () async => null,
    );
    addTearDown(() async {
      await apiLan.closeStream();
      lanCtrl.dispose();
    });
    await lanCtrl.initialize();
    await lanCtrl.connectAndSync();

    expect(lanCtrl.connectionNotifier.value, ConnectionPhase.connected);
    expect(lanCtrl.profileNotifier.value?.baseUrl, 'http://192.168.31.88:3721');
    expect((await storageLan.load())?.baseUrl, 'http://192.168.31.88:3721');

    // 4. 在家 Wi-Fi ↔ 出门 Tailscale 双向无感切换（零重配对）：
    //    在家连上时经 /genesis 自动学到 Tailscale 地址，出门自动切 Tailscale，回家自动切回局域网
    var atHome = true;
    final apiDual = FakePsyberApiClient()
      ..genesis = const GenesisStatus(
        initialized: true,
        named: true,
        hasChatProvider: true,
        timezone: 'Asia/Shanghai',
        sleepStart: '23:30',
        sleepEnd: '07:30',
        serverUrls: <String>[
          'http://192.168.1.23:3721',
          'http://100.88.12.34:3721',
        ],
      )
      ..checkHealthHandler = (String url) async {
        final ok = atHome
            ? url == 'http://192.168.1.23:3721'
            : url == 'http://100.88.12.34:3721';
        if (ok) {
          return const HealthInfo(
            ok: true,
            version: '0.1.0',
            instanceId: 'inst-test-001',
            serverTimeMs: 1795046400000,
          );
        }
        throw const ApiException(statusCode: 503, code: 'UNREACHABLE', message: 'unreachable');
      };
    final storageDual = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://192.168.1.23:3721',
        token: 'tok-dual-1',
        deviceId: 'dev-iphone-1',
        instanceId: 'inst-test-001',
        deviceName: 'iPhone',
      ),
    );
    final dualCtrl = AppController(
      api: apiDual,
      storage: storageDual,
      lanDiscovery: const _FakeLanDiscoveryService(<DiscoveredServer>[]),
      localPairHintLoader: () async => null,
    );
    addTearDown(() async {
      await apiDual.closeStream();
      dualCtrl.dispose();
    });

    // 在家首次连接：自动记住 Tailscale 备选地址
    await dualCtrl.initialize();
    await dualCtrl.connectAndSync();
    expect(dualCtrl.profileNotifier.value?.baseUrl, 'http://192.168.1.23:3721');
    expect(dualCtrl.profileNotifier.value?.backupUrls, contains('http://100.88.12.34:3721'));

    // 出门切 5G + Tailscale：自动竞速切到 100.88.12.34，并保留家里局域网地址为备选
    atHome = false;
    await dualCtrl.connectAndSync();
    expect(dualCtrl.connectionNotifier.value, ConnectionPhase.connected);
    expect(dualCtrl.profileNotifier.value?.baseUrl, 'http://100.88.12.34:3721');
    expect(dualCtrl.profileNotifier.value?.backupUrls, contains('http://192.168.1.23:3721'));

    // 回家关 Tailscale 连 Wi-Fi：自动切回 192.168.1.23，并继续保留 Tailscale 为备选
    atHome = true;
    await dualCtrl.connectAndSync();
    expect(dualCtrl.connectionNotifier.value, ConnectionPhase.connected);
    expect(dualCtrl.profileNotifier.value?.baseUrl, 'http://192.168.1.23:3721');
    expect(dualCtrl.profileNotifier.value?.backupUrls, contains('http://100.88.12.34:3721'));
  }, variant: TargetPlatformVariant.only(TargetPlatform.macOS));

  testWidgets('TurnJournalCard 温和随机台词、流式单行思绪预览与苹果原生原地翻译切换', (tester) async {
    // 1. 稳定哈希：同文本台词一致，不同文本产生温和变化
    final p1 = TurnJournalCard.pickPhrase('Let me think about tea.', isStreaming: false);
    final p1Again = TurnJournalCard.pickPhrase('Let me think about tea.', isStreaming: false);
    expect(p1, p1Again);
    expect(TurnJournalCard.finishedThinkPhrases, contains(p1));
    final varied = <String>{
      for (var i = 0; i < 12; i++)
        TurnJournalCard.pickPhrase('sample seed #$i', isStreaming: false),
    };
    expect(varied.length, greaterThan(1));
    expect(
      TurnJournalCard.extractLatestSnippet('First line\n\nSecond line\n   '),
      'Second line',
    );

    // 2. 注入假原生翻译桥：测试流式单行预览 + 纯思考弹层原地翻译/原文切换与缓存
    final fakeTranslation = _FakeTranslationBridge(
      responses: const {
        'First line\nSecond line': '第一行译文\n第二行译文',
        'Check memory first': '先翻一下记忆',
      },
    );
    NativeTranslationBridge.debugOverride = fakeTranslation;
    addTearDown(() {
      NativeTranslationBridge.debugOverride = null;
    });

    final api = FakePsyberApiClient()
      ..history = [
        const TimelineItem(
          id: 'ev_tr_pure',
          seq: 1,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'chat',
          content: '今天喝点热茶吧。',
          thinking: 'First line\nSecond line',
          createdAt: 1795046401000,
        ),
      ];
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 打开纯思考弹层，点击「翻译」原地切换为译文，再切回「原文」
    await tester.tap(find.byKey(const Key('thinking_toggle')));
    await tester.pumpAndSettle();
    expect(find.textContaining('First line'), findsOneWidget);
    expect(find.byKey(const Key('thinking_translate_button')), findsOneWidget);
    // 回归 flutter#196761：思考正文需走 SelectionArea + Text 而非 SelectableText，避免 macOS AX 下切译文闪退
    expect(
      find.descendant(
        of: find.byKey(const Key('thinking_body')),
        matching: find.byType(SelectableText),
      ),
      findsNothing,
    );

    await tester.tap(find.byKey(const Key('thinking_translate_button')));
    await tester.pumpAndSettle();
    expect(fakeTranslation.callCount, 1);
    expect(find.byKey(const Key('thinking_translated_badge')), findsOneWidget);
    expect(find.textContaining('第一行译文'), findsOneWidget);
    expect(find.text('原文'), findsOneWidget);
    expect(
      find.descendant(
        of: find.byKey(const Key('thinking_body')),
        matching: find.byType(SelectableText),
      ),
      findsNothing,
    );

    // 切回原文再切回译文：命中内存缓存不再重复调桥
    await tester.tap(find.byKey(const Key('thinking_translate_button')));
    await tester.pumpAndSettle();
    expect(find.textContaining('First line'), findsOneWidget);
    await tester.tap(find.byKey(const Key('thinking_translate_button')));
    await tester.pumpAndSettle();
    expect(fakeTranslation.callCount, 1);
    expect(find.textContaining('第一行译文'), findsOneWidget);

    // 关掉弹层，测试流式阶段的单行思绪预览
    Navigator.of(tester.element(find.byKey(const Key('thinking_body')))).pop();
    await tester.pumpAndSettle();

    api.emitSse('turn.start', {'turnId': 'turn_stream_preview', 'mode': 'chat'});
    api.emitSse('turn.thinking', {
      'turnId': 'turn_stream_preview',
      'delta': 'Line A\nChecking latest thought',
    });
    await tester.pump();
    expect(find.byKey(const Key('thinking_stream_ticker')), findsOneWidget);
    expect(find.textContaining('Checking latest thought'), findsOneWidget);
  });

  testWidgets(
    '设置页本机授权目录增删校验与 HTTP MCP Authorization 凭证注入',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient()
        ..settings = const SettingsSnapshot(
          timezone: 'Asia/Shanghai',
          providers: <String, ProviderSettingsView>{},
          bash: BashSettings(
            deskDir: '/Users/demo/.psyber/desk',
            allowedDirs: <String>['/Users/demo/Notes'],
          ),
        );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'psb_tok_tools',
          deviceId: 'dev_tools',
          instanceId: 'inst_tools',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_toolsDevices')));
      await tester.pumpAndSettle();

      // 1. 本机授权目录：展示默认书桌与已有目录，拦截重复并支持增删
      expect(find.byKey(const Key('allowed_dir_desk_path')), findsOneWidget);
      expect(find.text('/Users/demo/Notes'), findsOneWidget);

      final dirInput = find.byKey(const Key('allowed_dir_input'));
      final dirAddBtn = find.byKey(const Key('allowed_dir_add_button'));
      await tester.ensureVisible(dirInput);
      await tester.pumpAndSettle();
      await tester.enterText(dirInput, '/Users/demo/Notes');
      await tester.ensureVisible(dirAddBtn);
      await tester.pumpAndSettle();
      await tester.tap(dirAddBtn);
      await tester.pumpAndSettle();
      expect(find.text('该目录已在授权列表中'), findsOneWidget);

      await tester.enterText(dirInput, '~/Documents/books');
      await tester.ensureVisible(dirAddBtn);
      await tester.pumpAndSettle();
      await tester.tap(dirAddBtn);
      await tester.pumpAndSettle();
      expect(
        (api.settingsPatches.last['bash'] as Map<String, dynamic>)['allowedDirs'],
        ['/Users/demo/Notes', '~/Documents/books'],
      );
      expect(find.text('~/Documents/books'), findsOneWidget);

      await tester.ensureVisible(find.byKey(const Key('allowed_dir_delete_0')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('allowed_dir_delete_0')));
      await tester.pumpAndSettle();
      expect(
        (api.settingsPatches.last['bash'] as Map<String, dynamic>)['allowedDirs'],
        ['~/Documents/books'],
      );

      // 2. 切到独立「MCP 扩展」分栏自定义添加 HTTP MCP：纯 Token 自动补 Bearer 并走 ${cred:<id>_auth}
      await tester.tap(find.byKey(const Key('settings_nav_mcpExtensions')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('mcp_add_custom_button')));
      await tester.pumpAndSettle();

      await tester.enterText(find.byKey(const Key('mcp_id_field')), 'remote-docs');
      await tester.tap(find.text('本地子进程 (stdio)'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('远程 HTTP (streamable_http)').last);
      await tester.pumpAndSettle();

      await tester.enterText(
        find.byKey(const Key('mcp_url_field')),
        'https://mcp.example.test/mcp/',
      );
      await tester.enterText(find.byKey(const Key('mcp_auth_field')), 'tok_plain_123');
      await tester.tap(find.byKey(const Key('mcp_save_button')));
      await tester.pumpAndSettle();

      final patch = api.settingsPatches.last;
      final savedServers = patch['mcpServers'] as List<dynamic>;
      final added = savedServers.last as Map<String, dynamic>;
      expect(added['id'], 'remote-docs');
      expect(
        (added['headers'] as Map<String, dynamic>)['Authorization'],
        'Bearer \${cred:remote-docs_auth}',
      );
      expect(
        (patch['mcpSecrets'] as Map<String, dynamic>)['remote-docs_auth'],
        'tok_plain_123',
      );
    },
  );

  testWidgets(
    '伴看窗口选择器支持空列表保留 auto 勾选、3 秒自动刷新、手动刷新与三态内容模式切换',
    (tester) async {
      tester.view.physicalSize = const Size(1280, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      var listCalls = 0;
      final api = FakePsyberApiClient()
        ..cinemaBridgeInfo = const CinemaBridgeInfo(
          bridgeUrl: 'http://127.0.0.1:18765',
          configured: true,
          reachable: true,
          autoStart: true,
          canAutoStart: true,
          contentMode: 'drama',
          contentModeOverride: 'auto',
        )
        ..activeActivity = const ActivitySessionView(
          id: 'act_cine_ui_1',
          slug: 'cinema',
          title: '漫长的季节',
          topicHint: '漫长的季节',
          status: 'active',
          startedAt: 1795046400000,
          lastHeartbeatAt: 1795046400000,
          metadata: <String, dynamic>{
            'bridgeConnected': true,
            'contentMode': 'drama',
            'contentModeOverride': 'auto',
          },
        );
      api.cinemaWindowsLoader = () async {
        listCalls += 1;
        if (listCalls == 1) {
          return CinemaWindowList.fromJson(const <String, dynamic>{
            'windows': <Object>[],
            'activeWindowId': null,
            'selectionMode': 'auto',
          });
        }
        return CinemaWindowList.fromJson(const <String, dynamic>{
          'windows': <Object>[
            {'window_id': 201, 'owner': 'IINA', 'title': '漫长的季节 第1集'},
            {'window_id': 202, 'owner': 'Chrome', 'title': '花儿与少年 第3期'},
          ],
          'activeWindowId': 202,
          'selectionMode': 'manual',
        });
      };

      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('right_drawer_button')));
      await tester.pumpAndSettle();

      // 1. 验证三态模式菜单：初始自动识别为影视，切锁定综艺后再切回自动
      expect(find.text('自动·影视'), findsOneWidget);
      await tester.tap(find.byKey(const Key('cinema_mode_menu_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('锁定综艺模式'));
      await tester.pumpAndSettle();
      expect(api.selectedCinemaModes, ['variety']);
      expect(find.text('综艺模式'), findsOneWidget);

      await tester.tap(find.byKey(const Key('cinema_mode_menu_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.textContaining('自动识别'));
      await tester.pumpAndSettle();
      expect(api.selectedCinemaModes, ['variety', 'auto']);
      expect(find.text('自动·影视'), findsOneWidget);

      // 2. 打开选窗口弹窗：即便初始列表为空，selectionMode=auto 仍勾选「自动识别播放器窗口」
      await tester.tap(find.text('选窗口'));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('cinema_window_auto_check')), findsOneWidget);
      expect(find.textContaining('暂未检测到打开的视频窗口'), findsOneWidget);

      // 3. 3 秒定时静默刷新触发后，列表出现新窗口并高亮当前 activeWindowId=202
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(listCalls, greaterThanOrEqualTo(2));
      expect(find.byKey(const Key('cinema_window_auto_check')), findsNothing);
      expect(find.byKey(const Key('cinema_window_check_202')), findsOneWidget);

      // 4. 手动刷新按钮可正常触发，并可点选目标窗口
      final callsBeforeManual = listCalls;
      await tester.tap(find.byKey(const Key('cinema_window_refresh_button')));
      await tester.pumpAndSettle();
      expect(listCalls, greaterThan(callsBeforeManual));

      await tester.tap(find.byKey(const Key('cinema_window_item_201')));
      await tester.pumpAndSettle();
      expect(api.selectedCinemaWindows, [201]);
    },
  );

  test('refreshSnapshot 恢复在途 activeTurn 时清空旧 turnFailureNotifier 避免错误条残留', () async {
    final api = FakePsyberApiClient()
      ..activeTurnId = 'turn_recovered_1'
      ..activeTurn = const ActiveTurnState(
        turnId: 'turn_recovered_1',
        mode: 'wake',
        text: '刚醒来给你回消息',
      );
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-clear-fail',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    controller.turnFailureNotifier.value = const TurnFailureState(
      turnId: 'turn_old_failed',
      code: 'PROVIDER_ERROR',
      message: '旧报错',
      retryable: true,
    );

    await controller.refreshSnapshot();
    expect(controller.activeTurnNotifier.value?.turnId, 'turn_recovered_1');
    expect(controller.turnFailureNotifier.value, isNull);
  });

  testWidgets('伴看唤醒轮显示左对齐伴看卡（含沉默轮）且隐藏旧版无快照伴看唤醒字样，普通唤醒保留原样', (tester) async {
    tester.view.physicalSize = const Size(1280, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final now = DateTime.now().millisecondsSinceEpoch;
    final api = FakePsyberApiClient()
      ..history = [
        // 1. 历史遗留无 cinemaSnapshot 的伴看 wake_trigger -> 彻底隐藏
        TimelineItem(
          id: 'wt_cinema_legacy',
          seq: 1,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'wake_trigger',
          content: '一起看《测试悬疑剧》（进度 05:00），刚收拢了一段新剧情与台词',
          wakePhrase: '一起看视频时醒的',
          createdAt: now - 30000,
        ),
        // 2. 非伴看普通 wake_trigger（即便历史意外带了 cinemaSnapshot）-> 仍照常渲染 WakeTriggerRow
        TimelineItem(
          id: 'wt_normal',
          seq: 2,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'wake_trigger',
          content: '一次性闹钟到点',
          wakePhrase: '闹钟响了',
          cinemaSnapshot: CinemaTurnSnapshot(
            sessionId: 'act_1',
            title: '测试悬疑剧',
            bridgeConnected: true,
            capturedAt: now - 20000,
          ),
          createdAt: now - 20000,
        ),
        // 3. 新版伴看唤醒（开口回复）-> 左对齐伴看卡，无「一起看视频时醒的」
        TimelineItem(
          id: 'wt_cinema_spoken',
          seq: 3,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'wake_trigger',
          content: '一起看《测试悬疑剧》（进度 12:03），刚收拢了一段新剧情与台词',
          wakePhrase: '一起看视频时醒的',
          cinemaSnapshot: CinemaTurnSnapshot(
            sessionId: 'act_1',
            title: '测试悬疑剧',
            progress: '12:03 / 45:00',
            bridgeConnected: true,
            gridMediaHash: 'hash_grid_1',
            gridMediaUrl: '/api/v1/media/hash_grid_1',
            relaySegmentsCount: 2,
            weavedTimeline: const ['📍 12:03 / 45:00', '主角发现了藏在书架后的钥匙。'],
            capturedAt: now - 10000,
          ),
          createdAt: now - 10000,
        ),
        TimelineItem(
          id: 'asst_cinema_spoken',
          seq: 4,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'wake',
          content: '他居然这么快就找到钥匙了。',
          ownTime: true,
          createdAt: now - 9000,
        ),
        // 4. 新版伴看唤醒（沉默轮 [SILENT]）-> 照样显示伴看卡 + 下方沉默行
        TimelineItem(
          id: 'wt_cinema_silent',
          seq: 5,
          sessionId: 'sess_1',
          role: 'user',
          kind: 'wake_trigger',
          content: '一起看《测试悬疑剧》（进度 18:20），刚收拢了一段新剧情与台词',
          wakePhrase: '一起看视频时醒的',
          cinemaSnapshot: CinemaTurnSnapshot(
            sessionId: 'act_1',
            title: '测试悬疑剧',
            progress: '18:20 / 45:00',
            bridgeConnected: true,
            relaySegmentsCount: 1,
            weavedTimeline: const ['📍 18:20 / 45:00', '一段安静的过场戏。'],
            capturedAt: now - 5000,
          ),
          createdAt: now - 5000,
        ),
        TimelineItem(
          id: 'asst_cinema_silent',
          seq: 6,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'wake',
          content: '[SILENT]',
          silent: true,
          ownTime: true,
          createdAt: now - 4000,
        ),
      ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 旧版无快照伴看唤醒被隐藏，且页面不出现「一起看视频时醒的」
    expect(find.byKey(const Key('wake_trigger_row_wt_cinema_legacy')), findsNothing);
    expect(find.text('一起看视频时醒的'), findsNothing);

    // 普通唤醒保留文字提示，绝不被伴看卡劫持
    expect(find.byKey(const Key('wake_trigger_row_wt_normal')), findsOneWidget);
    expect(find.byKey(const Key('cinema_snapshot_card_wt_normal')), findsNothing);
    expect(find.text('闹钟响了'), findsOneWidget);

    // 开口伴看唤醒：显示伴看卡（左对齐）+ 下方助手消息
    expect(find.byKey(const Key('cinema_snapshot_card_wt_cinema_spoken')), findsOneWidget);
    expect(find.text('12:03 · 测试悬疑剧'), findsOneWidget);
    expect(find.text('分镜图 · 2 段新剧情'), findsOneWidget);
    expect(find.text('他居然这么快就找到钥匙了。'), findsOneWidget);

    // 沉默伴看唤醒：显示伴看卡 + 下方沉默行
    expect(find.byKey(const Key('cinema_snapshot_card_wt_cinema_silent')), findsOneWidget);
    expect(find.text('18:20 · 测试悬疑剧'), findsOneWidget);
    expect(find.text('1 段新剧情'), findsOneWidget);
    expect(find.byKey(const Key('silence_item_asst_cinema_silent')), findsOneWidget);

    // 校验唤醒伴看卡左对齐（位于阅读列左侧而非右侧）
    final cardRect = tester.getRect(find.byKey(const Key('cinema_snapshot_card_wt_cinema_spoken')));
    final rowRect = tester.getRect(find.byKey(const Key('wake_trigger_row_wt_cinema_spoken')));
    expect((cardRect.left - rowRect.left).abs(), lessThan(12.0));
  });

  testWidgets('cinema.get_frame_at 在流式与落盘助手回复上方渲染独立回看胶囊，点击弹出灯箱', (tester) async {
    tester.view.physicalSize = const Size(1280, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final now = DateTime.now().millisecondsSinceEpoch;
    final api = FakePsyberApiClient()
      ..history = [
        TimelineItem(
          id: 'asst_lookback_1',
          seq: 1,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'chat',
          content: '你看他手里拿的其实是半张地图。',
          toolSummary: const [
            ToolSummaryItem(
              name: 'cinema.get_frame_at',
              label: '回看 12:03 画面',
              ok: true,
              previewImageUrl: '/api/v1/media/lookback_hash_1',
            ),
          ],
          createdAt: now - 5000,
        ),
      ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 持久化助手回复上方展示独立回看胶囊，位于回复正文之上，且不重复出现在 TurnJournalCard
    final persistedCard = find.byKey(const Key('cinema_lookback_asst_lookback_1_0'));
    final replyText = find.text('你看他手里拿的其实是半张地图。');
    expect(persistedCard, findsOneWidget);
    expect(find.byType(TurnJournalCard), findsNothing);
    expect(replyText, findsOneWidget);
    expect(find.text('回看 12:03 画面'), findsOneWidget);
    expect(find.text('回看历史帧 · 点看大图'), findsOneWidget);
    expect(tester.getTopLeft(persistedCard).dy, lessThan(tester.getTopLeft(replyText).dy));

    // 2. 点击回看胶囊弹出全屏灯箱（顶部带回看标题）
    await tester.tap(persistedCard);
    await tester.pumpAndSettle();
    expect(find.byType(InteractiveViewer), findsOneWidget);
    expect(find.text('回看 12:03 画面'), findsNWidgets(2));
    await tester.tap(find.byType(IconButton).last);
    await tester.pumpAndSettle();

    // 3. 流式阶段：running 显示调取中，done 带 previewImageUrl 后立即展示回看胶囊，且不重复渲染 TurnJournalCard
    api.emitSse('turn.start', {'turnId': 'turn_lb_live', 'mode': 'chat'});
    api.emitSse('turn.tool', {
      'turnId': 'turn_lb_live',
      'callId': 'tc_lb_1',
      'name': 'cinema.get_frame_at',
      'label': '回看 30 秒前画面',
      'kind': 'general',
      'status': 'running',
      'step': 0,
    });
    await tester.pump();
    expect(find.byKey(const Key('streaming_cinema_lookback_tc_lb_1')), findsOneWidget);
    expect(find.byType(TurnJournalCard), findsNothing);
    expect(find.text('正在调取历史帧…'), findsOneWidget);

    api.emitSse('turn.tool', {
      'turnId': 'turn_lb_live',
      'callId': 'tc_lb_1',
      'name': 'cinema.get_frame_at',
      'label': '回看 30 秒前画面',
      'kind': 'general',
      'status': 'done',
      'step': 0,
      'previewImageUrl': '/api/v1/media/lookback_hash_2',
    });
    api.emitSse('turn.text', {'turnId': 'turn_lb_live', 'delta': '刚才那一幕门确实没关严。'});
    await tester.pump();
    expect(find.byKey(const Key('streaming_cinema_lookback_tc_lb_1')), findsOneWidget);
    expect(find.byType(TurnJournalCard), findsNothing);
    expect(find.text('回看 30 秒前画面'), findsOneWidget);
    expect(find.text('刚才那一幕门确实没关严。'), findsOneWidget);

    // 4. 无连接档案或无图回退态不显示「点看大图」提示
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: const Scaffold(
          body: CinemaLookbackFrameCard(
            label: '回看 12:03 画面',
            previewImageUrl: '/api/v1/media/lookback_hash_1',
          ),
        ),
      ),
    );
    expect(find.text('回看历史帧'), findsOneWidget);
    expect(find.text('回看历史帧 · 点看大图'), findsNothing);
  });

  testWidgets('伴看采集丢失视频窗口（hasWindow=false）：快照胶囊与顶部伴看条均醒目提示，不默默沿用老画面', (tester) async {
    final snapLost = CinemaTurnSnapshot.fromJson(const {
      'sessionId': 'act_win_lost',
      'title': '请回答1988十周年',
      'progress': '~00:00:33 / 1:32:58',
      'bridgeConnected': true,
      'hasWindow': false,
      'reusedGrid': true,
      'bridgeNote': '伴看采集暂未检测到视频窗口，本轮画面与台词未更新。',
      'weavedTimeline': <String>['📍 画面 #1 (09:44:59) · 台词+切镜'],
      'capturedAt': 1796608142000,
    });
    expect(snapLost.hasWindow, isFalse);
    expect(
      CinemaTurnSnapshot.fromJson(const {
        'sessionId': 'act_win_default',
        'title': '请回答1988十周年',
      }).hasWindow,
      isTrue,
    );

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: Column(
            children: [
              ActivityBannerSlot(
                session: const ActivitySessionView(
                  id: 'act_win_lost',
                  slug: 'cinema',
                  title: '请回答1988十周年',
                  topicHint: '请回答1988十周年',
                  status: 'active',
                  startedAt: 1796607800000,
                  lastHeartbeatAt: 1796608142000,
                  metadata: <String, dynamic>{
                    'bridgeConnected': true,
                    'hasWindow': false,
                    'progress': '~00:00:33 / 1:32:58',
                  },
                ),
                profile: null,
                onEndActivity: () async {},
              ),
              CinemaSnapshotCard(
                messageId: 'ev_win_lost',
                snapshot: snapLost,
              ),
            ],
          ),
        ),
      ),
    );

    expect(find.textContaining('暂未检测到视频窗口'), findsOneWidget);
    expect(find.byKey(const Key('cinema_snapshot_window_lost_ev_win_lost')), findsOneWidget);
    expect(find.text('未检测到视频窗口 · ~00:00:33'), findsOneWidget);
    expect(find.text('沿用 ~00:00:33 画面'), findsNothing);

    await tester.tap(find.byKey(const Key('cinema_snapshot_window_lost_ev_win_lost')));
    await tester.pumpAndSettle();
    expect(find.text('伴看采集暂未检测到视频窗口，本轮画面与台词未更新。'), findsOneWidget);
  });

  testWidgets('未检测到视频窗口（has_window=false）：桥接卡片隐藏旧剧名并展示未检测到视频窗口', (tester) async {
    final parsed = CinemaBridgeInfo.fromJson(const <String, dynamic>{
      'bridgeUrl': 'in-process',
      'configured': true,
      'reachable': true,
      'health': <String, dynamic>{
        'ok': true,
        'has_window': false,
        'active_drama': '旧剧名',
        'episode_title': '旧剧名 第9集',
      },
    });
    expect(parsed.hasWindow, isFalse);

    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient()..cinemaBridgeInfo = parsed;
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-nowin',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('right_drawer_button')));
    await tester.pumpAndSettle();

    expect(find.textContaining('旧剧名'), findsNothing);
    expect(find.text('暂未检测到视频窗口'), findsWidgets);
    expect(find.text('当前剧集角色（0）'), findsOneWidget);
  });

  testWidgets('活跃会话关窗（hasWindow=false）且角色为空时展示暂未检测到视频窗口', (tester) async {
    tester.view.physicalSize = const Size(1280, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient()
      ..activeActivity = const ActivitySessionView(
        id: 'act-nowin-1',
        slug: 'cinema',
        title: '旧剧名',
        topicHint: '旧剧名',
        status: 'active',
        startedAt: 1760000000000,
        lastHeartbeatAt: 1760000000000,
        metadata: <String, dynamic>{
          'hasWindow': false,
          'bridgeConnected': true,
        },
      );
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('right_drawer_button')));
    await tester.pumpAndSettle();

    expect(find.text('暂未检测到视频窗口'), findsWidgets);
    expect(find.text('当前剧集角色（0）'), findsOneWidget);
  });

  testWidgets('架子页展示影视列表、进入详情并拆阅防剧透分集剧情与对方批注', (tester) async {
    final api = FakePsyberApiClient();
    const item = HubItemRecord(
      id: 'item_1',
      kind: 'screen',
      title: '白夜追凶',
      year: 2017,
      creator: '王伟',
      tags: <String>['悬疑', '犯罪'],
      overview: '一场灭门惨案牵出双胞胎兄弟日夜交替查案的故事。',
      enrichStatus: 'done',
    );
    const userPart = HubParticipantRecord(
      itemId: 'item_1',
      actor: 'user',
      status: 'doing',
      progressValue: 1020000,
      progressLabel: 'S1E02',
    );
    const residentPart = HubParticipantRecord(
      itemId: 'item_1',
      actor: 'resident',
      status: 'doing',
      progressValue: 1031500,
      progressLabel: 'S1E03 25:00',
      stance: 'loved',
      impression: '节奏太紧凑了',
    );
    api.hubItems = <HubItemSummary>[
      const HubItemSummary(
        item: item,
        userParticipant: userPart,
        residentParticipant: residentPart,
        noteCount: 1,
        plotCount: 1,
      ),
    ];
    api.hubDetails['item_1'] = const HubItemDetail(
      item: item,
      userParticipant: userPart,
      residentParticipant: residentPart,
      plots: <HubPlotEntryView>[
        HubPlotEntryView(
          id: 'plot_1',
          itemId: 'item_1',
          anchorOrder: 1031500,
          anchorLabel: 'S1E03',
          source: 'cinema_digest',
          locked: true,
        ),
      ],
      notes: <HubNoteView>[
        HubNoteView(
          id: 'note_1',
          itemId: 'item_1',
          actor: 'resident',
          noteType: 'note',
          anchorOrder: 1031500,
          anchorLabel: 'S1E03',
          spoilerGuard: true,
          locked: true,
        ),
      ],
    );

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3721',
        token: 'tok',
        instanceId: 'inst_hub',
        deviceId: 'dev_hub',
        deviceName: 'Test Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    await controller.initialize();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: ShelfPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('架子'), findsOneWidget);
    expect(find.text('白夜追凶'), findsOneWidget);
    expect(find.text('剧情 1'), findsOneWidget);
    expect(find.text('批注 1'), findsOneWidget);

    await tester.tap(find.byKey(const Key('hub_item_card_item_1')));
    await tester.pumpAndSettle();

    expect(find.text('超出你当前进度，已自动防剧透折叠'), findsOneWidget);
    expect(find.text('提前展开的 S1E03 客观剧情梗概。'), findsNothing);
    expect(find.text('拆阅后的剧透批注正文'), findsNothing);

    await tester.tap(find.byKey(const Key('reveal_plot_plot_1')));
    await tester.pumpAndSettle();
    expect(api.hubRevealPlotCalls, 1);
    expect(find.text('提前展开的 S1E03 客观剧情梗概。'), findsOneWidget);

    await tester.ensureVisible(find.byKey(const Key('open_note_note_1')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('open_note_note_1')));
    await tester.pumpAndSettle();
    expect(api.hubOpenNoteCalls, 1);
    expect(find.text('拆阅后的剧透批注正文'), findsOneWidget);
  });

  testWidgets('架子详情页：伴看实录降级条支持重新总结与确认删除单条剧情', (tester) async {
    final api = FakePsyberApiClient();
    const item = HubItemRecord(
      id: 'item_plot_ops',
      kind: 'screen',
      title: '日落时分说爱你',
      enrichStatus: 'done',
    );
    const userPart = HubParticipantRecord(
      itemId: 'item_plot_ops',
      actor: 'user',
      status: 'doing',
      mode: 'together',
      progressValue: 2040000,
      progressLabel: 'S2E04',
    );
    api.hubDetails['item_plot_ops'] = const HubItemDetail(
      item: item,
      userParticipant: userPart,
      plots: <HubPlotEntryView>[
        HubPlotEntryView(
          id: 'plot_concat_1',
          itemId: 'item_plot_ops',
          anchorOrder: 2012400,
          anchorLabel: 'S2E01',
          source: 'cinema_concat',
          activitySessionId: 'sess_1',
          locked: false,
          body: '一大段未总结的逐轮拼接伴看实录原文……',
        ),
      ],
    );

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3721',
        token: 'tok',
        instanceId: 'inst_hub_ops',
        deviceId: 'dev_hub_ops',
        deviceName: 'Test Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    await controller.initialize();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: ShelfDetailPage(controller: controller, itemId: 'item_plot_ops'),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('伴看实录 · 未总结'), findsOneWidget);
    expect(find.text('重新总结'), findsOneWidget);

    await tester.tap(find.byKey(const Key('resynthesize_plot_plot_concat_1')));
    await tester.pumpAndSettle();
    expect(api.hubResynthesizePlotCalls, 1);
    expect(find.text('伴看摘要'), findsOneWidget);
    expect(find.text('重新总结后的简洁剧情梗概。'), findsOneWidget);

    await tester.tap(find.byKey(const Key('delete_plot_plot_concat_1')));
    await tester.pumpAndSettle();
    expect(find.text('删除分集剧情'), findsOneWidget);
    await tester.tap(find.widgetWithText(FilledButton, '删除'));
    await tester.pumpAndSettle();
    expect(api.hubDeletePlotCalls, 1);
    expect(find.byKey(const Key('hub_plot_plot_concat_1')), findsNothing);
  });

  testWidgets('架子详情页：360px 窄屏长分集标签与降级重跑按钮不发生 RenderFlex 溢出', (tester) async {
    tester.view.physicalSize = const Size(360, 720);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    final api = FakePsyberApiClient();
    const item = HubItemRecord(
      id: 'item_plot_narrow',
      kind: 'screen',
      title: '测试长标题剧集',
      enrichStatus: 'done',
    );
    const userPart = HubParticipantRecord(
      itemId: 'item_plot_narrow',
      actor: 'user',
      status: 'doing',
      mode: 'together',
      progressValue: 1120000,
      progressLabel: 'S1E12',
    );
    api.hubDetails['item_plot_narrow'] = const HubItemDetail(
      item: item,
      userParticipant: userPart,
      plots: <HubPlotEntryView>[
        HubPlotEntryView(
          id: 'plot_narrow_1',
          itemId: 'item_plot_narrow',
          anchorOrder: 1120000,
          anchorLabel: '第 12 集：风起云涌的夜晚与漫长告别特别篇',
          source: 'cinema_concat',
          activitySessionId: 'sess_narrow',
          locked: false,
          body: '窄屏下的实录降级条目正文。',
        ),
      ],
    );

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3721',
        token: 'tok',
        instanceId: 'inst_hub_narrow',
        deviceId: 'dev_hub_narrow',
        deviceName: 'Test Phone',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    await controller.initialize();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: ShelfDetailPage(controller: controller, itemId: 'item_plot_narrow'),
      ),
    );
    await tester.pumpAndSettle();

    expect(tester.takeException(), isNull);
    expect(find.text('伴看实录 · 未总结'), findsOneWidget);
    expect(find.text('重新总结'), findsOneWidget);
  });

  testWidgets('伴看主演表导入弹窗：默认勾选前 6 位未入表主演、超过 8 人温和提醒、导入后刷新角色表', (tester) async {
    tester.view.physicalSize = const Size(1280, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient()
      ..activeActivity = const ActivitySessionView(
        id: 'act_cast_1',
        slug: 'cinema',
        title: '漫长的季节',
        topicHint: '漫长的季节',
        status: 'active',
        startedAt: 1795046400000,
        lastHeartbeatAt: 1795046400000,
        metadata: <String, dynamic>{'bridgeConnected': true},
      )
      ..cinemaCharacters = <CinemaCharacterItem>[
        const CinemaCharacterItem(name: '王响', drama: '漫长的季节', aliases: '范伟'),
      ]
      ..cinemaCastCandidatesResponse = CinemaCastCandidatesResponse(
        keyConfigured: true,
        drama: '漫长的季节',
        matchedFrom: 'hub',
        tmdb: const CinemaCastTmdbMatch(
          tmdbId: 224810,
          mediaType: 'tv',
          title: '漫长的季节',
          year: 2023,
        ),
        cast: <CinemaCastCandidate>[
          const CinemaCastCandidate(
            tmdbPersonId: 100,
            actorName: '范伟',
            characterName: '王响',
            suggestedName: '王响',
            suggestedAliases: '范伟',
            episodeCount: 12,
            alreadyExists: true,
            existingName: '王响',
          ),
          for (var i = 1; i <= 9; i++)
            CinemaCastCandidate(
              tmdbPersonId: 100 + i,
              actorName: '演员$i',
              characterName: '角色$i',
              suggestedName: '角色$i',
              suggestedAliases: '演员$i',
              order: i,
              episodeCount: 12 - i,
            ),
        ],
      );

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('right_drawer_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('cinema_import_cast_button')), findsOneWidget);

    await tester.tap(find.byKey(const Key('cinema_import_cast_button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('cinema_cast_import_dialog')), findsOneWidget);
    expect(find.text('来自架子'), findsOneWidget);
    expect(find.text('已在表内'), findsOneWidget);
    // 默认只勾选前 6 位尚未入表的主演，且未触发 >8 提醒
    expect(find.text('导入已选 (6)'), findsOneWidget);
    expect(find.byKey(const Key('cinema_cast_over_limit_warning')), findsNothing);

    // 切换全选未入表（9 人）-> 弹出温和提醒（非阻塞）
    await tester.tap(find.byKey(const Key('cinema_cast_toggle_all_button')));
    await tester.pumpAndSettle();
    expect(find.text('导入已选 (9)'), findsOneWidget);
    expect(find.byKey(const Key('cinema_cast_over_limit_warning')), findsOneWidget);

    // 提交导入 -> 弹窗关闭并更新伴看角色表
    await tester.tap(find.byKey(const Key('cinema_cast_import_submit_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('cinema_cast_import_dialog')), findsNothing);
    expect(api.importedCinemaCastBatches.length, 1);
    expect(controller.cinemaCharactersNotifier.value.length, 10);
    expect(find.byKey(const Key('cinema_char_chip_角色1')), findsOneWidget);
  });

  testWidgets('伴看主演表导入弹窗回归：无 Key 内联保存、切剧保留候选条、占位剧名回落与行内改名', (tester) async {
    tester.view.physicalSize = const Size(1280, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient()
      ..hubTmdbKeyConfigured = false
      ..cinemaBridgeInfo = const CinemaBridgeInfo(
        bridgeUrl: 'http://127.0.0.1:18765',
        configured: true,
        reachable: true,
        autoStart: true,
        canAutoStart: true,
        activeDrama: '',
      )
      ..activeActivity = const ActivitySessionView(
        id: 'act_cast_2',
        slug: 'cinema',
        title: '一起看视频',
        topicHint: 'cinema',
        status: 'active',
        startedAt: 1795046400000,
        lastHeartbeatAt: 1795046400000,
        metadata: <String, dynamic>{'bridgeConnected': true},
      );

    const searchCandidates = <CinemaCastSearchCandidate>[
      CinemaCastSearchCandidate(
        tmdbId: 111,
        mediaType: 'tv',
        title: '候选剧A',
        year: 2022,
      ),
      CinemaCastSearchCandidate(
        tmdbId: 222,
        mediaType: 'tv',
        title: '候选剧B',
        year: 2024,
      ),
    ];

    api.cinemaCastCandidatesHandler = ({
      String? drama,
      String? query,
      int? tmdbId,
      String? mediaType,
    }) {
      if (!api.hubTmdbKeyConfigured) {
        return const CinemaCastCandidatesResponse(
          keyConfigured: false,
          drama: '',
        );
      }
      // 模拟后端 explicit 切换时仅返回当前剧演员且不回传 searchCandidates
      if (tmdbId == 222) {
        return const CinemaCastCandidatesResponse(
          keyConfigured: true,
          drama: '',
          matchedFrom: 'explicit',
          tmdb: CinemaCastTmdbMatch(
            tmdbId: 222,
            mediaType: 'tv',
            title: '',
          ),
          searchCandidates: <CinemaCastSearchCandidate>[],
          cast: <CinemaCastCandidate>[
            CinemaCastCandidate(
              tmdbPersonId: 902,
              actorName: '演员B',
              characterName: '角色B全名',
              suggestedName: '角色B全名',
              suggestedAliases: '演员B',
            ),
          ],
        );
      }
      if ((query ?? '').trim().isNotEmpty) {
        return const CinemaCastCandidatesResponse(
          keyConfigured: true,
          drama: '候选剧A',
          matchedFrom: 'search',
          tmdb: CinemaCastTmdbMatch(
            tmdbId: 111,
            mediaType: 'tv',
            title: '候选剧A',
            year: 2022,
          ),
          searchCandidates: searchCandidates,
          cast: <CinemaCastCandidate>[
            CinemaCastCandidate(
              tmdbPersonId: 901,
              actorName: '演员A',
              characterName: '角色A',
              suggestedName: '角色A',
              suggestedAliases: '演员A',
            ),
          ],
        );
      }
      return const CinemaCastCandidatesResponse(keyConfigured: true, drama: '');
    };

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('right_drawer_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('cinema_import_cast_button')));
    await tester.pumpAndSettle();

    // 占位剧名不应预填进搜索框，且展示内联 TMDB Key 配置面板
    final searchField = tester.widget<TextField>(find.byKey(const Key('cinema_cast_search_field')));
    expect(searchField.controller?.text, isEmpty);
    expect(find.byKey(const Key('cinema_cast_tmdb_key_field')), findsOneWidget);

    // 填入搜索词与 Key 并保存
    await tester.enterText(find.byKey(const Key('cinema_cast_search_field')), '候选剧');
    await tester.enterText(find.byKey(const Key('cinema_cast_tmdb_key_field')), 'demo-tmdb-key');
    await tester.tap(find.byKey(const Key('cinema_cast_tmdb_key_save_button')));
    await tester.pumpAndSettle();
    expect(api.hubTmdbKeyConfigured, isTrue);
    expect(find.text('《候选剧A》 (2022) · 剧集'), findsOneWidget);
    expect(find.byKey(const Key('cinema_cast_switch_222')), findsOneWidget);

    // 切换候选剧目 222 -> 标题/年份更新为候选剧B，且切换栏仍保留
    await tester.tap(find.byKey(const Key('cinema_cast_switch_222')));
    await tester.pumpAndSettle();
    expect(find.text('《候选剧B》 (2024) · 剧集'), findsOneWidget);
    expect(find.byKey(const Key('cinema_cast_switch_111')), findsOneWidget);
    expect(find.text('角色B全名'), findsOneWidget);

    // 行内调整角色名与别名
    await tester.tap(find.byKey(const Key('cinema_cast_edit_0')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('cinema_cast_edit_name_0')), '小B');
    await tester.enterText(find.byKey(const Key('cinema_cast_edit_aliases_0')), 'B哥、演员B');
    await tester.tap(find.byKey(const Key('cinema_cast_edit_save_0')));
    await tester.pumpAndSettle();
    expect(find.text('小B'), findsOneWidget);

    // 导入提交应使用候选剧B（绝不是占位词「一起看视频」）以及改名后的字段，并自动附带 TMDB 绑定信息
    expect(find.byKey(const Key('cinema_cast_bind_button')), findsOneWidget);
    expect(find.text('导入并绑定 (1)'), findsOneWidget);
    await tester.tap(find.byKey(const Key('cinema_cast_import_submit_button')));
    await tester.pumpAndSettle();
    expect(api.importedCinemaCastBatches.length, 1);
    final batch = api.importedCinemaCastBatches.single;
    expect(batch['drama'], '候选剧B');
    expect(batch['bindTmdbId'], 222);
    expect(batch['bindMediaType'], 'tv');
    final items = batch['items'] as List<dynamic>;
    expect((items.single as Map<String, dynamic>)['name'], '小B');
    expect((items.single as Map<String, dynamic>)['aliases'], 'B哥、演员B');
    await tester.pump(const Duration(milliseconds: 350));
  });

  testWidgets('伴看主演表导入弹窗回归：boundItem 匹配时隐藏绑定按钮，切候选后可独立绑定并刷新候选态', (tester) async {
    tester.view.physicalSize = const Size(1280, 900);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    // 验证 CinemaCastCandidatesResponse.fromJson 正确解析 boundItem
    final parsed = CinemaCastCandidatesResponse.fromJson(<String, dynamic>{
      'keyConfigured': true,
      'drama': '世界的主人',
      'sourceDrama': 'The World of Love',
      'matchedFrom': 'search',
      'boundItem': <String, dynamic>{
        'id': 'hub_item_1',
        'title': '世界的主人',
        'tmdbId': 202501,
        'mediaType': 'movie',
      },
      'tmdb': <String, dynamic>{
        'tmdbId': 202501,
        'mediaType': 'movie',
        'title': '世界的主人',
        'year': 2025,
      },
      'cast': <dynamic>[],
    });
    expect(parsed.boundItem?.id, 'hub_item_1');
    expect(parsed.boundItem?.tmdbId, 202501);
    expect(parsed.boundItem?.mediaType, 'movie');

    var currentBoundTmdbId = 202501;
    var candidatesRequestCount = 0;
    final api = FakePsyberApiClient()
      ..hubTmdbKeyConfigured = true
      ..activeActivity = const ActivitySessionView(
        id: 'act_cast_bind',
        slug: 'cinema',
        title: 'The World of Love',
        topicHint: 'the-world-of-love',
        status: 'active',
        startedAt: 1795046400000,
        lastHeartbeatAt: 1795046400000,
        metadata: <String, dynamic>{'bridgeConnected': true, 'dramaName': 'The World of Love'},
      );

    const candidates = <CinemaCastSearchCandidate>[
      CinemaCastSearchCandidate(
        tmdbId: 202501,
        mediaType: 'movie',
        title: '世界的主人',
        year: 2025,
      ),
      CinemaCastSearchCandidate(
        tmdbId: 202502,
        mediaType: 'movie',
        title: '另一部作品',
        year: 2024,
      ),
    ];

    api.cinemaCastCandidatesHandler = ({
      String? drama,
      String? query,
      int? tmdbId,
      String? mediaType,
    }) {
      candidatesRequestCount += 1;
      final selectedId = tmdbId ?? currentBoundTmdbId;
      final selectedTitle = selectedId == 202502 ? '另一部作品' : '世界的主人';
      final boundTitle = currentBoundTmdbId == 202502 ? '另一部作品' : '世界的主人';
      return CinemaCastCandidatesResponse(
        keyConfigured: true,
        drama: boundTitle,
        sourceDrama: 'The World of Love',
        matchedFrom: tmdbId != null ? 'explicit' : 'search',
        boundItem: CinemaCastBoundItem(
          id: 'hub_item_1',
          title: boundTitle,
          tmdbId: currentBoundTmdbId,
          mediaType: 'movie',
        ),
        tmdb: CinemaCastTmdbMatch(
          tmdbId: selectedId,
          mediaType: 'movie',
          title: selectedTitle,
          year: selectedId == 202502 ? 2024 : 2025,
        ),
        searchCandidates: candidates,
        cast: <CinemaCastCandidate>[
          CinemaCastCandidate(
            tmdbPersonId: selectedId,
            actorName: '主演$selectedId',
            characterName: '角色$selectedId',
            suggestedName: '角色$selectedId',
            suggestedAliases: '主演$selectedId',
          ),
        ],
      );
    };

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'demo-session-value',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('right_drawer_button')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('cinema_import_cast_button')));
    await tester.pumpAndSettle();

    // 即使 matchedFrom == 'search'，只要 boundItem 与当前 tmdb 匹配，就不应再显示绑定按钮
    expect(find.byKey(const Key('cinema_cast_bind_button')), findsNothing);
    expect(find.text('导入已选 (1)'), findsOneWidget);

    // 切换到未绑定的候选 202502 -> 显示绑定按钮
    await tester.tap(find.byKey(const Key('cinema_cast_switch_202502')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('cinema_cast_bind_button')), findsOneWidget);

    // 点击绑定 -> 绑定成功后刷新候选列表，绑定按钮再次消失
    final beforeBindCalls = candidatesRequestCount;
    currentBoundTmdbId = 202502;
    await tester.tap(find.byKey(const Key('cinema_cast_bind_button')));
    await tester.pumpAndSettle();
    expect(candidatesRequestCount, greaterThan(beforeBindCalls));
    expect(find.byKey(const Key('cinema_cast_bind_button')), findsNothing);
  });

  testWidgets('Spec 09 书桌页与聊天 DeskCard：展示置顶便利贴、共享文件夹树、子目录新建且不展示门缝纸条', (tester) async {
    final api = FakePsyberApiClient();
    const pinnedNote = DeskNoteDetail(
      path: 'todo.md',
      title: '今日小清单',
      kind: 'checklist',
      author: 'user',
      pinned: true,
      excerpt: '拿快递',
      checklistSummary: SpaceChecklistSummary(done: 0, total: 1),
      createdAt: 1700000000000,
      updatedAt: 1700000001000,
      content: '- [ ] 拿快递',
      raw: '- [ ] 拿快递',
    );
    const nestedNote = DeskNoteDetail(
      path: 'trips/kyoto/packing.md',
      title: '京都打包清单',
      kind: 'note',
      author: 'resident',
      pinned: false,
      excerpt: '记得带转换插头',
      createdAt: 1700000000500,
      updatedAt: 1700000001500,
      content: '记得带转换插头',
      raw: '记得带转换插头',
    );
    api.deskDetails['todo.md'] = pinnedNote;
    api.deskDetails['trips/kyoto/packing.md'] = nestedNote;
    api.deskOverview = const DeskOverview(
      items: <DeskNoteSummary>[pinnedNote, nestedNote],
      doorNotes: <DeskDoorNoteItem>[
        DeskDoorNoteItem(
          id: 'dn_1',
          role: 'user',
          content: '出门买菜啦',
          createdAt: 1700000002000,
        ),
      ],
    );
    api.history = <TimelineItem>[
      const TimelineItem(
        id: 'ev_desk_card',
        seq: 1,
        sessionId: 'sess_1',
        role: 'assistant',
        kind: 'chat',
        content: '我放了一张纸条在书桌上。',
        deskCards: <DeskCardItem>[
          DeskCardItem(
            path: 'todo.md',
            title: '今日小清单',
            action: 'updated',
            excerpt: '拿快递',
            kind: 'checklist',
          ),
        ],
        createdAt: 1700000003000,
      ),
    ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-desk',
        deviceId: 'dev-1',
        deviceName: 'test-mac',
        instanceId: 'inst-desk',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(controller.dispose);
    await controller.initialize();

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DeskPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('书桌'), findsOneWidget);
    expect(find.text('桌边置顶便利贴'), findsOneWidget);
    expect(find.text('今日小清单'), findsOneWidget);
    expect(find.text('共享文件树'), findsOneWidget);
    expect(find.text('门缝纸条'), findsNothing);
    expect(find.byKey(const Key('desk_folder_trips')), findsOneWidget);
    expect(find.byKey(const Key('desk_folder_trips/kyoto')), findsOneWidget);
    expect(find.text('京都打包清单'), findsOneWidget);

    // 折叠与展开目录
    await tester.tap(find.byKey(const Key('desk_folder_trips/kyoto')));
    await tester.pumpAndSettle();
    expect(find.text('京都打包清单'), findsNothing);
    await tester.tap(find.byKey(const Key('desk_folder_trips/kyoto')));
    await tester.pumpAndSettle();
    expect(find.text('京都打包清单'), findsOneWidget);

    // 在子目录内直接新建纸页
    await tester.tap(find.byKey(const Key('desk_folder_new_trips/kyoto')));
    await tester.pumpAndSettle();
    final folderField = tester.widget<TextField>(find.byKey(const Key('desk_note_folder_input')));
    expect(folderField.controller?.text, 'trips/kyoto');
    await tester.enterText(find.byKey(const Key('desk_note_title_input')), '晚饭想法');
    await tester.enterText(find.byKey(const Key('desk_note_content_input')), '煮番茄牛腩');
    await tester.ensureVisible(find.byKey(const Key('desk_save_note_btn')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('desk_save_note_btn')));
    await tester.pumpAndSettle();
    expect(find.text('晚饭想法'), findsOneWidget);
    expect(
      api.deskOverview.items.any((item) => item.title == '晚饭想法' && item.path.startsWith('trips/kyoto/')),
      isTrue,
    );
  });

  testWidgets('Spec 09 双向抽屉页：我的抽屉随手记与私藏匣、回应 TA 的查阅请求且绝无强拆按钮', (tester) async {
    final api = FakePsyberApiClient();
    api.myDrawerNotes = const <UserDrawerNoteSummary>[
      UserDrawerNoteSummary(
        id: 'n_1',
        title: '晚风随手记',
        kind: 'note',
        visibleTitle: false,
        excerpt: '今晚风很舒服',
        createdAt: 1700000000000,
        updatedAt: 1700000001000,
      ),
    ];
    api.myCollections = const <UserCollectionItem>[
      UserCollectionItem(
        id: 'c_1',
        kind: 'quote',
        excerpt: '慢一点也没关系。',
        note: '很温柔的一句',
        createdAt: 1700000000000,
        updatedAt: 1700000000000,
      ),
    ];
    api.residentDrawerEntries = const <ResidentDrawerEntrySummary>[
      ResidentDrawerEntrySummary(
        path: 'rain.md',
        title: '雨夜随笔',
        createdAt: 1700000000000,
        updatedAt: 1700000002000,
      ),
    ];
    api.drawerRequests = const DrawerRequestsBundle(
      incoming: <DrawerAccessRequestItem>[
        DrawerAccessRequestItem(
          id: 'req_in_1',
          requester: 'resident',
          targetOwner: 'user',
          targetId: 'n_1',
          targetTitle: '周末旅行计划',
          reason: '我也想看看计划',
          status: 'pending',
          replyNote: '',
          createdAt: 1700000003000,
        ),
      ],
    );

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-drawer',
        deviceId: 'dev-1',
        deviceName: 'test-mac',
        instanceId: 'inst-drawer',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(controller.dispose);
    await controller.initialize();

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DrawerPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('晚风随手记'), findsOneWidget);
    expect(find.text('藏深处'), findsOneWidget);

    await tester.tap(find.byKey(const Key('drawer_subtab_collections')));
    await tester.pumpAndSettle();
    expect(find.text('慢一点也没关系。'), findsOneWidget);
    expect(find.textContaining('很温柔的一句'), findsOneWidget);

    await tester.tap(find.byKey(const Key('drawer_tab_resident')));
    await tester.pumpAndSettle();
    expect(find.text('雨夜随笔'), findsOneWidget);
    expect(find.textContaining('周末旅行计划'), findsOneWidget);
    expect(find.text('确认拆封'), findsNothing);

    await tester.tap(find.text('摆上书桌'));
    await tester.pumpAndSettle();
    expect(api.drawerDecisionCalls.length, 1);
    expect(api.drawerDecisionCalls.first['decision'], 'move_to_desk');
  });

  testWidgets('Spec 09 审查回归：启动刷新请求角标、>5 书桌卡折叠以及非 Markdown 桌角文件只读预览', (tester) async {
    final api = FakePsyberApiClient()
      ..drawerRequests = const DrawerRequestsBundle(
        incoming: <DrawerAccessRequestItem>[
          DrawerAccessRequestItem(
            id: 'req_init_1',
            requester: 'resident',
            targetOwner: 'user',
            targetId: 'n_init',
            targetTitle: '早安清单',
            reason: '想看看',
            status: 'pending',
            replyNote: '',
            createdAt: 1796800100000,
          ),
        ],
      )
      ..deskOverview = const DeskOverview(
        files: <DeskFileSummary>[
          DeskFileSummary(
            path: 'snippet.txt',
            name: 'snippet.txt',
            mimeType: 'text/plain',
            isImage: false,
            size: 120,
            updatedAt: 1796800100000,
          ),
        ],
      )
      ..deskDetails['snippet.txt'] = const DeskNoteDetail(
        path: 'snippet.txt',
        title: 'snippet.txt',
        kind: 'note',
        author: 'resident',
        pinned: false,
        excerpt: 'raw text',
        createdAt: 1796800100000,
        updatedAt: 1796800100000,
        content: 'raw text line 1',
        raw: 'raw text line 1',
      )
      ..history = <TimelineItem>[
        TimelineItem(
          id: 'ev_many_desk',
          seq: 1,
          sessionId: 'sess_1',
          role: 'assistant',
          kind: 'chat',
          content: '整理好了桌面',
          createdAt: 1796800200000,
          deskCards: List<DeskCardItem>.generate(
            7,
            (i) => DeskCardItem(
              path: 'note-$i.md',
              title: '书桌卡 $i',
              action: 'created',
              excerpt: '内容 $i',
            ),
          ),
        ),
      ];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-reg',
        deviceId: 'dev-1',
        deviceName: 'test-mac',
        instanceId: 'inst-test-001',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });
    await controller.initialize();
    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 启动后应拉取到待处理抽屉查阅请求角标
    expect(controller.pendingIncomingDrawerRequestCountNotifier.value, 1);

    // 2. >5 张书桌卡仅直接展示前 5 张并折叠其余 2 张
    expect(find.text('书桌卡 0'), findsOneWidget);
    expect(find.text('书桌卡 4'), findsOneWidget);
    expect(find.text('书桌卡 5'), findsNothing);
    expect(find.text('以及其余 2 个书桌文件'), findsOneWidget);

    // 3. 传入非 Markdown initialFilePath 打开 DeskPage 时进入只读预览而非 Markdown 编辑器
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DeskPage(
          controller: controller,
          initialFilePath: 'snippet.txt',
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('desk_raw_preview_text')), findsOneWidget);
    expect(find.text('raw text line 1'), findsOneWidget);
    expect(find.byKey(const Key('desk_save_note_btn')), findsNothing);
  });

  testWidgets('Spec 09 书桌归属与共创守卫：仅自己独有笔记可收回抽屉，对方与共创笔记改为收进私藏匣', (tester) async {
    final api = FakePsyberApiClient();
    const userSolo = DeskNoteDetail(
      path: 'mine.md',
      title: '我的独有便签',
      kind: 'note',
      author: 'user',
      contributors: <String>['user'],
      coauthored: false,
      canUserMoveToDrawer: true,
      pinned: false,
      excerpt: '仅我自己写的',
      createdAt: 1700000000000,
      updatedAt: 1700000003000,
      content: '仅我自己写的',
      raw: '仅我自己写的',
    );
    const coauthoredNote = DeskNoteDetail(
      path: 'co.md',
      title: '共创周末计划',
      kind: 'note',
      author: 'resident',
      contributors: <String>['resident', 'user'],
      coauthored: true,
      canUserMoveToDrawer: false,
      pinned: false,
      excerpt: '一起改过的计划',
      createdAt: 1700000000000,
      updatedAt: 1700000002000,
      content: '一起改过的计划',
      raw: '一起改过的计划',
    );
    api.deskDetails['mine.md'] = userSolo;
    api.deskDetails['co.md'] = coauthoredNote;
    api.deskOverview = const DeskOverview(
      items: <DeskNoteSummary>[userSolo, coauthoredNote],
    );

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-own',
        deviceId: 'dev-1',
        deviceName: 'test-mac',
        instanceId: 'inst-own',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(controller.dispose);
    await controller.initialize();

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DeskPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('你放上的'), findsOneWidget);
    expect(find.text('共创'), findsOneWidget);

    await tester.tap(find.text('我的独有便签'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('desk_move_to_drawer_btn')), findsOneWidget);
    expect(find.byKey(const Key('desk_copy_to_collections_btn')), findsNothing);
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();

    await tester.tap(find.text('共创周末计划'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('desk_move_to_drawer_btn')), findsNothing);
    expect(find.byKey(const Key('desk_copy_to_collections_btn')), findsOneWidget);
    await tester.tap(find.byKey(const Key('desk_copy_to_collections_btn')));
    await tester.pumpAndSettle();
    expect(api.myCollections.length, 1);
    expect(api.myCollections.first.title, '共创周末计划');
    expect(api.deskOverview.items.any((i) => i.path == 'co.md'), isTrue);
  });

  testWidgets('Spec 09 Phase 3 时间胶囊火漆拆封、提前拆封二次确认与笔记贴图上传', (tester) async {
    final api = FakePsyberApiClient();
    const readyDeskCap = DeskNoteDetail(
      path: 'capsule-ready.md',
      title: '给今天拆封的书桌信',
      kind: 'note',
      author: 'resident',
      contributors: <String>['resident'],
      coauthored: false,
      canUserMoveToDrawer: false,
      pinned: false,
      excerpt: '',
      unlockAt: '2026-12-09',
      capsuleState: 'ready',
      createdAt: 1795046400000,
      updatedAt: 1795046400000,
      content: '',
      raw: '',
    );
    api.sealedDeskBodies['capsule-ready.md'] = '拆封成功！这是写给今天的书桌惊喜。';
    api.deskDetails['capsule-ready.md'] = readyDeskCap;
    api.deskOverview = const DeskOverview(items: <DeskNoteSummary>[readyDeskCap]);

    const sealedDrawerCap = UserDrawerNoteDetail(
      id: 'cap-drawer-1',
      title: '明年春天的秘密',
      kind: 'note',
      visibleTitle: false,
      excerpt: '',
      unlockAt: '2027-03-01',
      capsuleState: 'sealed',
      createdAt: 1795046400000,
      updatedAt: 1795046400000,
      content: '',
      raw: '',
    );
    api.sealedDrawerBodies['cap-drawer-1'] = '提前拆封出来的抽屉秘密。';
    api.myDrawerDetails['cap-drawer-1'] = sealedDrawerCap;
    api.myDrawerNotes = const <UserDrawerNoteSummary>[sealedDrawerCap];

    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://localhost:3721',
        token: 'tok-cap',
        deviceId: 'dev-1',
        deviceName: 'test-mac',
        instanceId: 'inst-test-001',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(controller.dispose);
    await controller.initialize();

    // 1. 书桌到期胶囊：不剧透正文 → 点开见火漆信封 → 点「拆开火漆读信」后展示全文与纪念条
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DeskPage(
          controller: controller,
          imagePicker: () async => const PickedImage(
            bytes: <int>[137, 80, 78, 71],
            filename: 'sunset.png',
            mimeType: 'image/png',
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('给今天拆封的书桌信'), findsOneWidget);
    expect(find.text('已到期 · 可拆封'), findsOneWidget);
    expect(find.textContaining('拆封成功'), findsNothing);

    await tester.tap(find.text('给今天拆封的书桌信'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('capsule_wax_envelope')), findsOneWidget);
    expect(find.byKey(const Key('capsule_unseal_btn')), findsOneWidget);

    await tester.tap(find.byKey(const Key('capsule_unseal_btn')));
    await tester.pumpAndSettle();
    expect(api.unsealDeskCalls, 1);
    expect(find.textContaining('拆封成功！这是写给今天的书桌惊喜。'), findsAtLeastNWidgets(1));
    expect(find.textContaining('已于 2026-12-09 拆封'), findsOneWidget);
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();

    // 2. 书桌新建带图片的时间胶囊
    await tester.tap(find.byKey(const Key('desk_new_note_btn')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('capsule_toggle_chip')));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byKey(const Key('space_add_image_btn')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('space_add_image_btn')));
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byKey(const Key('desk_note_title_input')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('desk_note_title_input')), '带图胶囊');
    await tester.ensureVisible(find.byKey(const Key('desk_note_content_input')));
    await tester.pumpAndSettle();
    await tester.enterText(find.byKey(const Key('desk_note_content_input')), '封存的旅行照片与日记');
    await tester.ensureVisible(find.byKey(const Key('desk_save_note_btn')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('desk_save_note_btn')));
    await tester.pumpAndSettle();

    final createdDesk = api.deskOverview.items.firstWhere((i) => i.title == '带图胶囊');
    expect(createdDesk.capsuleState, 'sealed');
    expect(createdDesk.unlockAt, isNotNull);

    // 3. 我的抽屉未到期胶囊：需二次确认才提前拆封
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DrawerPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.text('明年春天的秘密'), findsOneWidget);
    await tester.tap(find.text('明年春天的秘密'));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('capsule_wax_envelope')), findsOneWidget);
    expect(find.text('递给 TA 看一次'), findsNothing);

    await tester.tap(find.byKey(const Key('capsule_early_unseal_btn')));
    await tester.pumpAndSettle();
    expect(find.text('提前拆开火漆？'), findsOneWidget);
    await tester.tap(find.byKey(const Key('capsule_confirm_early_unseal_btn')));
    await tester.pumpAndSettle();

    expect(api.unsealDrawerCalls, 1);
    expect(find.textContaining('提前拆封出来的抽屉秘密。'), findsAtLeastNWidgets(1));
  });

  testWidgets('审查回归：SpaceImageStrip 仅对同源媒体附带 Bearer 头，火漆拆封失败自动复位可重试', (tester) async {
    final api = FakePsyberApiClient()..failNextUnsealDesk = true;
    const readyCap = DeskNoteDetail(
      path: 'retry-cap.md',
      title: '失败重试胶囊',
      kind: 'note',
      author: 'resident',
      contributors: <String>['resident'],
      coauthored: false,
      canUserMoveToDrawer: false,
      pinned: false,
      excerpt: '',
      unlockAt: '2026-12-09',
      capsuleState: 'ready',
      createdAt: 1795046400000,
      updatedAt: 1795046400000,
      content: '',
      raw: '',
    );
    api.sealedDeskBodies['retry-cap.md'] = '重试后拆封出来的正文！';
    api.deskDetails['retry-cap.md'] = readyCap;
    api.deskOverview = const DeskOverview(items: <DeskNoteSummary>[readyCap]);

    const profile = ConnectionProfile(
      baseUrl: 'http://localhost:3721',
      token: 'tok-img-auth',
      deviceId: 'dev-1',
      deviceName: 'test-mac',
      instanceId: 'inst-test-001',
    );
    final controller = AppController(api: api, storage: MemorySessionStorage(profile));
    addTearDown(controller.dispose);
    await controller.initialize();

    // 1. 验证 SpaceImageStrip 同源带 Authorization 头、外链不带
    final sameOriginRef = 'media:${'c' * 64}';
    const externalUrl = 'https://example.com/pic.png';
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: SpaceImageStrip(
            profile: profile,
            imageRefs: <String>[sameOriginRef, externalUrl],
          ),
        ),
      ),
    );
    final images = tester.widgetList<Image>(find.byType(Image)).toList();
    expect(images.length, 2);
    final firstProvider = images[0].image as NetworkImage;
    final secondProvider = images[1].image as NetworkImage;
    expect(firstProvider.headers?['Authorization'], 'Bearer tok-img-auth');
    expect(secondProvider.headers, isNull);

    // 2. 验证拆封失败后火漆动画恢复不透明度且可再次点击成功拆封
    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: DeskPage(controller: controller),
      ),
    );
    await tester.pumpAndSettle();

    await tester.tap(find.text('失败重试胶囊'));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const Key('capsule_unseal_btn')));
    await tester.pumpAndSettle();

    expect(api.unsealDeskCalls, 1);
    expect(find.byKey(const Key('capsule_unseal_btn')), findsOneWidget);

    await tester.tap(find.byKey(const Key('capsule_unseal_btn')));
    await tester.pumpAndSettle();

    expect(api.unsealDeskCalls, 2);
    expect(find.textContaining('重试后拆封出来的正文！'), findsAtLeastNWidgets(1));
  });

  testWidgets(
    '设置页独立 MCP 扩展分栏（总开关启停与子工具折叠）、内置 Tavily 联网搜索与内置工具分组折叠',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 900);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      api.settings = const SettingsSnapshot(
        webSearch: WebSearchSettings(enabled: true, tavilyKeyConfigured: false),
        mcpServers: [
          McpServerView(
            id: 'fetch',
            enabled: true,
            transport: 'stdio',
            command: 'uvx',
            trustLevel: 'confirm',
            status: 'connected',
            toolCount: 2,
            tools: ['mcp.fetch.fetch_url', 'mcp.fetch.extract'],
          ),
        ],
        tools: [
          ToolCatalogItemView(
            name: 'read',
            tier: 1,
            category: '记忆读写',
            security: 'auto',
            description: '精读记忆卡片',
            locked: true,
            enabled: true,
          ),
          ToolCatalogItemView(
            name: 'set_mood',
            tier: 3,
            category: '表达与边界',
            security: 'auto',
            description: '更新个签',
            locked: false,
            enabled: true,
          ),
          ToolCatalogItemView(
            name: 'mcp.fetch.fetch_url',
            tier: 3,
            category: '外部 MCP',
            security: 'confirm',
            description: '抓取网页正文',
            locked: false,
            enabled: true,
          ),
          ToolCatalogItemView(
            name: 'mcp.fetch.extract',
            tier: 3,
            category: '外部 MCP',
            security: 'confirm',
            description: '提取网页摘要',
            locked: false,
            enabled: true,
          ),
        ],
      );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('settings_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('settings_nav_toolsDevices')));
      await tester.pumpAndSettle();

      // 1. 内置联网搜索卡片：未配 Key -> 弹窗配置 Key -> 状态切换为「已就绪 · 常驻」
      final webSearchCard = find.byKey(const Key('web_search_settings_card'));
      expect(webSearchCard, findsOneWidget);
      expect(
        find.descendant(of: webSearchCard, matching: find.text('未配置密钥')),
        findsOneWidget,
      );
      await tester.tap(find.byKey(const Key('web_search_configure_key_button')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const Key('web_search_tavily_key_input')),
        'tvly-ui-test-key',
      );
      await tester.tap(find.byKey(const Key('web_search_save_key_button')));
      await tester.pumpAndSettle();
      expect(
        (api.settingsPatches.last['webSearchSecrets'] as Map<String, dynamic>)['tavilyApiKey'],
        'tvly-ui-test-key',
      );
      expect(find.text('已就绪 · 常驻'), findsOneWidget);

      // 2. 内置工具清单默认按分组折叠，且排除外部 mcp.* 工具避免重复
      expect(find.byKey(const Key('tool_group_外部 MCP')), findsNothing);
      expect(find.byKey(const Key('tool_group_表达与边界')), findsOneWidget);
      expect(find.byKey(const Key('tool_switch_set_mood')), findsNothing);
      await tester.tap(find.byKey(const Key('tool_group_表达与边界')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('tool_switch_set_mood')), findsOneWidget);

      // 3. 切到独立「MCP 扩展」分栏：可展开子工具单开关，并支持整台 MCP 总开关一键停用
      await tester.tap(find.byKey(const Key('settings_nav_mcpExtensions')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('settings_mcp_extensions_list')), findsOneWidget);
      expect(find.byKey(const Key('mcp_toggle_fetch')), findsOneWidget);

      // 展开子工具并关闭其中一条子工具
      await tester.tap(find.byKey(const Key('mcp_tools_expand_fetch')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('tool_switch_mcp.fetch.fetch_url')), findsOneWidget);
      await tester.tap(find.byKey(const Key('tool_switch_mcp.fetch.fetch_url')));
      await tester.pumpAndSettle();
      expect(api.settingsPatches.last['disabledTools'], ['mcp.fetch.fetch_url']);

      // 点击整台 MCP 总开关 -> 一键停用整台服务，重连按钮置灰不可点
      await tester.tap(find.byKey(const Key('mcp_toggle_fetch')));
      await tester.pumpAndSettle();
      final mcpPatch = (api.settingsPatches.last['mcpServers'] as List<dynamic>).single
          as Map<String, dynamic>;
      expect(mcpPatch['id'], 'fetch');
      expect(mcpPatch['enabled'], false);
      expect(find.text('已停用'), findsOneWidget);
      expect(find.byKey(const Key('mcp_tools_expand_fetch')), findsNothing);
    },
  );

  testWidgets(
    'Spec 10 Phase 1：宽屏 RoomShell 左侧栏原地切换对话 / 空间（书桌·抽屉·星图）/ 架子，无冗余门缝纸条入口',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desktop_left_sidebar')), findsOneWidget);
      expect(find.byKey(const Key('door_notes_archive_entry')), findsNothing);
      expect(find.byKey(const Key('chat_input_field')), findsOneWidget);

      // 1. 书桌（合并桌面 / 我的抽屉 / TA 的抽屉 / 星图）
      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      expect(find.byType(DeskPage), findsOneWidget);

      // 2. 书桌内切到我的抽屉（随手记 / 私藏匣 / 门缝纸条）
      await tester.tap(find.byKey(const Key('desk_section_my_drawer')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('drawer_subtab_notes')), findsOneWidget);
      expect(find.byKey(const Key('drawer_subtab_collections')), findsOneWidget);
      expect(find.byKey(const Key('drawer_subtab_door_notes')), findsOneWidget);

      // 3. 书桌内切到星图占位页
      await tester.tap(find.byKey(const Key('desk_section_starmap')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('starmap_placeholder_view')), findsOneWidget);

      // 4. 书架 / 唱片机 / 影院三个生活空间
      await tester.tap(find.byKey(const Key('open_bookshelf_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('bookshelf_space_page')), findsOneWidget);

      await tester.tap(find.byKey(const Key('open_turntable_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('turntable_space_page')), findsOneWidget);

      await tester.tap(find.byKey(const Key('open_cinema_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('cinema_space_page')), findsOneWidget);

      // 5. 切回对话
      await tester.tap(find.byKey(const Key('nav_chat_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('chat_input_field')), findsOneWidget);
    },
  );

  testWidgets(
    'Spec 10 Phase 1：移动端左侧滑出抽屉同构切换对话 / 书桌 / 抽屉 / 星图 / 架子与内联外观',
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
    (tester) async {
      tester.view.physicalSize = const Size(420, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 初始为对话页，不显示底部胶囊，点击左上角呼出左侧滑出抽屉
      expect(find.byKey(const Key('chat_input_field')), findsOneWidget);
      expect(find.byKey(const Key('space_subtab_glass_capsule')), findsNothing);
      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('mobile_left_drawer')), findsOneWidget);
      expect(find.byKey(const Key('dual_status_card')), findsOneWidget);
      expect(find.byKey(const Key('settings_button')), findsOneWidget);
      expect(find.byKey(const Key('quick_appearance_button')), findsOneWidget);

      // 从左抽屉直达「书桌」：移动端不再显示底部悬浮切换胶囊
      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('space_subtab_glass_capsule')), findsNothing);
      expect(find.byType(DeskPage), findsOneWidget);

      // 书桌内顶部柔和分段胶囊切「我的抽屉」→「纸条」→「星图」
      await tester.tap(find.byKey(const Key('desk_section_my_drawer')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('drawer_subtab_notes')), findsOneWidget);
      expect(find.byKey(const Key('drawer_subtab_collections')), findsOneWidget);
      expect(find.byKey(const Key('drawer_subtab_door_notes')), findsOneWidget);

      await tester.tap(find.byKey(const Key('drawer_subtab_door_notes')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('drawer_door_notes_list')), findsOneWidget);

      await tester.tap(find.byKey(const Key('desk_section_starmap')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('starmap_placeholder_view')), findsOneWidget);

      // 通过左滑抽屉切换到「书架」与「影院」，全程不展示底部胶囊
      await tester.tap(find.byKey(const Key('space_mobile_status_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('open_bookshelf_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('bookshelf_space_page')), findsOneWidget);
      expect(find.byKey(const Key('space_subtab_glass_capsule')), findsNothing);

      await tester.tap(
        find.descendant(
          of: find.byKey(const Key('bookshelf_space_page')),
          matching: find.byKey(const Key('shelf_mobile_status_button')),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('open_cinema_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('cinema_space_page')), findsOneWidget);
      expect(find.byKey(const Key('space_subtab_glass_capsule')), findsNothing);

      // 在影院页点左上角呼出抽屉并切回「对话」
      await tester.tap(
        find.descendant(
          of: find.byKey(const Key('cinema_space_page')),
          matching: find.byKey(const Key('shelf_mobile_status_button')),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('nav_chat_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('chat_input_field')), findsOneWidget);
      expect(find.byKey(const Key('space_subtab_glass_capsule')), findsNothing);
    },
  );

  testWidgets(
    'Spec 10 Phase 2：斜杠指令支持中英文与全角触发、开门态 /note 塞纸条、修饰芯片互斥与发完复位',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 全角 ／纸条 模糊过滤出 /note
      await tester.enterText(find.byKey(const Key('chat_input_field')), '／纸条');
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('slash_command_menu')), findsOneWidget);
      expect(find.byKey(const Key('slash_cmd_note')), findsOneWidget);
      expect(find.byKey(const Key('slash_cmd_wrap')), findsNothing);

      // 选中 /note 后挂上 [纸条 ×] 芯片并清空输入词
      await tester.tap(find.byKey(const Key('slash_cmd_note')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('composer_modifier_chip_note')), findsOneWidget);
      expect(find.byKey(const Key('slash_command_menu')), findsNothing);

      // 工具栏不再展示独立 / 按钮，改为直接键入 / 触发
      expect(find.byKey(const Key('slash_command_trigger_button')), findsNothing);

      // 普通开门非勿扰态下，输入 / 不应展示 /urgent
      await tester.enterText(find.byKey(const Key('chat_input_field')), '/');
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('slash_command_menu')), findsOneWidget);
      expect(find.byKey(const Key('slash_cmd_urgent')), findsNothing);
      await tester.enterText(find.byKey(const Key('chat_input_field')), '');
      await tester.pumpAndSettle();

      // 对方处于自设勿扰态时，输入 / 应展示 /urgent，且与 /note 互斥替换
      controller.doorNotifier.value =
          controller.doorNotifier.value.copyWith(residentDndActive: true);
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('chat_input_field')), '/');
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('slash_command_menu')), findsOneWidget);
      await tester.tap(find.byKey(const Key('slash_cmd_urgent')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('composer_modifier_chip_urgent')), findsOneWidget);
      expect(find.byKey(const Key('composer_modifier_chip_note')), findsNothing);

      // 点芯片上的 × 可取消修饰，切回非勿扰态
      await tester.tap(find.byKey(const Key('clear_composer_modifier_chip')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('composer_modifier_chip_urgent')), findsNothing);
      controller.doorNotifier.value =
          controller.doorNotifier.value.copyWith(residentDndActive: false);
      await tester.pumpAndSettle();

      // 开门态直接输入行内 `/note 出门记得带伞`，应自动剥离前缀挂上 [纸条] 并以 doorNote: true 投递，发完自动复位
      await tester.enterText(find.byKey(const Key('chat_input_field')), '/note 出门记得带伞');
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('composer_modifier_chip_note')), findsOneWidget);
      await tester.tap(find.byKey(const Key('chat_send_button')));
      await tester.pumpAndSettle();

      expect(api.sentPayloads, hasLength(1));
      expect(api.sentPayloads.single['content'], '出门记得带伞');
      expect(api.sentPayloads.single['doorNote'], true);
      expect(find.byKey(const Key('composer_modifier_chip_note')), findsNothing);
    },
  );

  testWidgets(
    'Spec 10 Phase 3：桌面端书桌宽屏 Master-Detail 内联阅读与新建保存不弹 BottomSheet',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      const noteDetail = DeskNoteDetail(
        path: 'note-1.md',
        title: '桌面日记',
        kind: 'note',
        author: 'user',
        contributors: <String>['user'],
        coauthored: false,
        canUserMoveToDrawer: true,
        pinned: false,
        excerpt: '书桌上的正文内容',
        createdAt: 1795046400000,
        updatedAt: 1795046400000,
        content: '书桌上的正文内容',
        raw: '书桌上的正文内容',
      );
      final api = FakePsyberApiClient()
        ..deskOverview = const DeskOverview(items: <DeskNoteSummary>[noteDetail])
        ..deskDetails['note-1.md'] = noteDetail;
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desk_master_detail_pane')), findsOneWidget);
      expect(find.byKey(const Key('desk_detail_empty_state')), findsOneWidget);

      await tester.tap(find.text('桌面日记'));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desk_detail_empty_state')), findsNothing);
      expect(find.byType(BottomSheet), findsNothing);
      expect(
        find.descendant(
          of: find.byKey(const Key('desk_master_detail_pane')),
          matching: find.text('书桌上的正文内容'),
        ),
        findsOneWidget,
      );

      // 宽屏点击「记一张」直接于右侧内联编辑并保存，无模态弹窗
      await tester.tap(find.byKey(const Key('desk_new_note_btn')));
      await tester.pumpAndSettle();
      expect(find.byType(BottomSheet), findsNothing);
      await tester.enterText(find.byKey(const Key('desk_note_title_input')), '宽屏新便签');
      await tester.enterText(find.byKey(const Key('desk_note_content_input')), '左右分栏写字更从容');
      await tester.ensureVisible(find.byKey(const Key('desk_save_note_btn')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desk_save_note_btn')));
      await tester.pumpAndSettle();

      expect(find.byType(BottomSheet), findsNothing);
      expect(
        find.descendant(
          of: find.byKey(const Key('desk_master_detail_pane')),
          matching: find.text('左右分栏写字更从容'),
        ),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'Spec 10 Phase 3：桌面端抽屉宽屏 Master-Detail 支持随手记与私藏匣右侧内联展开',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      const drawerNote = UserDrawerNoteDetail(
        id: 'un_1',
        title: '私密随手记',
        kind: 'note',
        visibleTitle: false,
        excerpt: '只写给自己的正文',
        createdAt: 1795046400000,
        updatedAt: 1795046400000,
        content: '只写给自己的正文',
        raw: '只写给自己的正文',
      );
      const collectionItem = UserCollectionItem(
        id: 'col_1',
        kind: 'quote',
        title: '深夜摘录',
        excerpt: '雨声落在窗台上',
        note: '很喜欢这句',
        createdAt: 1795046400000,
        updatedAt: 1795046400000,
      );
      final api = FakePsyberApiClient()
        ..myDrawerNotes = const <UserDrawerNoteSummary>[drawerNote]
        ..myDrawerDetails['un_1'] = drawerNote
        ..myCollections = const <UserCollectionItem>[collectionItem];
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desk_section_my_drawer')));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('drawer_master_detail_pane')), findsOneWidget);
      expect(find.byKey(const Key('drawer_detail_empty_state')), findsOneWidget);

      await tester.tap(find.text('私密随手记'));
      await tester.pumpAndSettle();
      expect(find.byType(BottomSheet), findsNothing);
      expect(
        find.descendant(
          of: find.byKey(const Key('drawer_master_detail_pane')),
          matching: find.text('只写给自己的正文'),
        ),
        findsOneWidget,
      );

      // 切换至私藏匣并点选一条收藏，在右侧展开详情
      await tester.tap(find.byKey(const Key('drawer_subtab_collections')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('drawer_collection_empty_state')), findsOneWidget);

      await tester.tap(find.text('深夜摘录'));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('drawer_collection_detail_pane')), findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const Key('drawer_collection_detail_pane')),
          matching: find.text('雨声落在窗台上'),
        ),
        findsOneWidget,
      );
    },
  );

  testWidgets(
    'Spec 10 Phase 3：桌面端星图 fullBleed 隐藏纸纹并支持一键沉浸收起/展开侧栏',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('desktop_left_sidebar')), findsOneWidget);

      // 进入书桌 → 星图 fullBleed 模式：展示星图插槽与一键沉浸开关
      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desk_section_starmap')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('starmap_placeholder_view')), findsOneWidget);
      expect(find.byKey(const Key('starmap_immersive_toggle')), findsOneWidget);

      // 点击「沉浸模式」收起桌面左侧栏，再次点击「展开侧栏」恢复
      await tester.tap(find.byKey(const Key('starmap_immersive_toggle')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('desktop_left_sidebar')), findsNothing);

      await tester.tap(find.byKey(const Key('starmap_immersive_toggle')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('desktop_left_sidebar')), findsOneWidget);
    },
  );

  testWidgets(
    'Spec 10 Phase 3：移动端星图 fullBleed 切换为玻璃悬浮胶囊顶栏',
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
    (tester) async {
      tester.view.physicalSize = const Size(420, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desk_section_starmap')));
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('space_fullbleed_stack')), findsOneWidget);
      expect(find.byKey(const Key('space_subtab_glass_capsule')), findsNothing);
      expect(find.byKey(const Key('starmap_placeholder_view')), findsOneWidget);
    },
  );

  testWidgets(
    'Spec 10 Review 回归：关闭架子自动退回对话、左抽屉内联切换暖纸日夜外观',
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
    (tester) async {
      tester.view.physicalSize = const Size(420, 820);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 1. 通过左抽屉切到影院，再把 hubEnabled 关掉：RoomShell 应同步回退到对话而非留在影院页
      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('open_cinema_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('chat_input_field')), findsNothing);

      controller.settingsNotifier.value =
          SettingsSnapshot.fromJson(const {'hub': {'enabled': false}});
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('chat_input_field')), findsOneWidget);

      // 2. 打开左抽屉：书架 / 唱片机 / 影院入口均已隐藏，底部内联外观三态可直接原地切换
      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('open_bookshelf_entry')), findsNothing);
      expect(find.byKey(const Key('open_turntable_entry')), findsNothing);
      expect(find.byKey(const Key('open_cinema_entry')), findsNothing);
      await tester.tap(find.byKey(const Key('theme_mode_dark')));
      await tester.pumpAndSettle();
      expect(controller.themeModeNotifier.value, ThemeMode.dark);
      expect(controller.paletteNotifier.value, PsyberPalette.obsidianNight);
    },
  );

  testWidgets(
    'Spec 10 Review 回归：回复中 /wrap 显示回复中而非换段中，发送失败保留修饰芯片',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 1. 回复进行中打开 /：应展示「回复中」而非旋转「换段中…」
      controller.activeTurnNotifier.value = const ActiveTurnState(
        turnId: 'turn-busy-1',
        mode: 'chat',
      );
      await tester.pump();
      await tester.enterText(find.byKey(const Key('chat_input_field')), '/');
      await tester.pump();
      expect(find.text('回复中'), findsOneWidget);
      expect(find.text('换段中…'), findsNothing);

      controller.activeTurnNotifier.value = null;
      await tester.enterText(find.byKey(const Key('chat_input_field')), '');
      await tester.pump();

      // 2. 启用 /note 修饰芯片，首次发送失败时芯片应保留，重试成功后清空
      await tester.enterText(find.byKey(const Key('chat_input_field')), '/note');
      await tester.pump();
      await tester.tap(find.byKey(const Key('slash_cmd_note')));
      await tester.pump();
      expect(find.byKey(const Key('composer_modifier_chip_note')), findsOneWidget);

      api.failNextSend = true;
      await tester.enterText(find.byKey(const Key('chat_input_field')), '晚点再看');
      await tester.pump();
      await tester.tap(find.byKey(const Key('chat_send_button')));
      await tester.pumpAndSettle();
      expect(api.sentPayloads, isEmpty);
      expect(find.byKey(const Key('composer_modifier_chip_note')), findsOneWidget);

      await tester.tap(find.byKey(const Key('chat_send_button')));
      await tester.pumpAndSettle();
      expect(api.sentPayloads, hasLength(1));
      expect(api.sentPayloads.single['doorNote'], true);
      expect(find.byKey(const Key('composer_modifier_chip_note')), findsNothing);
    },
  );

  testWidgets(
    'Spec 10 Review 回归2：桌面端抽屉/架子顶栏不被浮标遮挡、架子详情右区展开且收起侧栏不撞标题',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      tester.view.physicalSize = const Size(1280, 800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      const item = HubItemRecord(
        id: 'item_1',
        kind: 'screen',
        title: '白夜追凶',
        year: 2017,
        creator: '王伟',
        enrichStatus: 'done',
      );
      const userPart = HubParticipantRecord(
        itemId: 'item_1',
        actor: 'user',
        status: 'doing',
        progressValue: 1020000,
        progressLabel: 'S1E02',
      );
      const residentPart = HubParticipantRecord(
        itemId: 'item_1',
        actor: 'resident',
        status: 'doing',
        progressValue: 1030000,
        progressLabel: 'S1E03',
      );
      final api = FakePsyberApiClient()
        ..hubItems = const <HubItemSummary>[
          HubItemSummary(
            item: item,
            userParticipant: userPart,
            residentParticipant: residentPart,
            noteCount: 0,
            plotCount: 0,
          ),
        ]
        ..hubDetails['item_1'] = const HubItemDetail(
          item: item,
          userParticipant: userPart,
          residentParticipant: residentPart,
          plots: <HubPlotEntryView>[],
          notes: <HubNoteView>[],
        );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 1. 书桌 → 我的抽屉页右上角「记一笔」不被 RoomShell right_drawer_button 遮挡且可真实点击
      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('desk_section_my_drawer')));
      await tester.pumpAndSettle();
      final rightActRect =
          tester.getRect(find.byKey(const Key('right_drawer_button')));
      final newDrawerNoteRect =
          tester.getRect(find.byKey(const Key('drawer_new_note_btn')));
      expect(rightActRect.overlaps(newDrawerNoteRect), isFalse);

      // 切换子标签时分段栏垂直位置保持稳定，不上下跳动
      final notesTabTopBefore =
          tester.getRect(find.byKey(const Key('drawer_subtab_notes'))).top;
      await tester.tap(find.byKey(const Key('drawer_subtab_collections')));
      await tester.pumpAndSettle();
      final notesTabTopAfter =
          tester.getRect(find.byKey(const Key('drawer_subtab_notes'))).top;
      expect(notesTabTopAfter, notesTabTopBefore);
      await tester.tap(find.byKey(const Key('drawer_subtab_notes')));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('drawer_new_note_btn')));
      await tester.pumpAndSettle();
      expect(find.text('写进我的抽屉'), findsOneWidget);

      // 2. 影院页不出现移动端头像/重复活动按钮，右上角「+」不撞全局浮标
      await tester.tap(find.byKey(const Key('open_cinema_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('shelf_mobile_status_button')), findsNothing);
      expect(find.byKey(const Key('shelf_mobile_activity_button')), findsNothing);
      final addHubRect = tester.getRect(
        find.descendant(
          of: find.byKey(const Key('cinema_space_page')),
          matching: find.byKey(const Key('add_hub_item_button')),
        ),
      );
      expect(rightActRect.overlaps(addHubRect), isFalse);

      // 3. 桌面端点击影院条目在右侧原地展开详情，左侧空间栏保持可见，可点返回退回列表
      await tester.tap(find.byKey(const Key('hub_item_card_item_1')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('desktop_left_sidebar')), findsOneWidget);
      expect(find.byKey(const Key('shelf_detail_back_button')), findsOneWidget);

      // 4. 收起左侧栏后，展开浮标与影院/书桌标题及返回按钮均不重叠
      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('desktop_left_sidebar')), findsNothing);
      final expandBtnRect =
          tester.getRect(find.byKey(const Key('left_drawer_button')));
      final detailBackRect =
          tester.getRect(find.byKey(const Key('shelf_detail_back_button')));
      expect(expandBtnRect.overlaps(detailBackRect), isFalse);

      await tester.tap(find.byKey(const Key('shelf_detail_back_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('hub_item_card_item_1')), findsOneWidget);
      final cinemaTitleRect = tester.getRect(
        find.descendant(
          of: find.byKey(const Key('cinema_space_page')),
          matching: find.text('影院'),
        ),
      );
      expect(expandBtnRect.overlaps(cinemaTitleRect), isFalse);

      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('open_desk_entry')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      final deskTitleRect = tester.getRect(
        find.descendant(
          of: find.byType(SpaceHubPage),
          matching: find.text('书桌'),
        ),
      );
      expect(expandBtnRect.overlaps(deskTitleRect), isFalse);
    },
  );

  testWidgets(
    'Spec 10 Review 回归3：360px 窄屏架子页在 RoomShell 内无溢出',
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
    (tester) async {
      tester.view.physicalSize = const Size(360, 760);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      await tester.tap(find.byKey(const Key('left_drawer_button')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('open_cinema_entry')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('cinema_space_page')), findsOneWidget);
      expect(
        find.descendant(
          of: find.byKey(const Key('cinema_space_page')),
          matching: find.byKey(const Key('shelf_mobile_status_button')),
        ),
        findsOneWidget,
      );
      expect(
        find.descendant(
          of: find.byKey(const Key('cinema_space_page')),
          matching: find.byKey(const Key('shelf_mobile_activity_button')),
        ),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    '架子 Phase 1b：影视/音乐切换、快捷播放、单曲歌词展阅与双人主题歌单添删曲目',
    (tester) async {
      final api = FakePsyberApiClient();
      final musicBridge = _FakeMusicBridge();
      const songItem = HubItemRecord(
        id: 'music_song_1',
        kind: 'music',
        title: '晴天',
        creator: '周杰伦',
        year: 2003,
        musicType: 'track',
        neteaseId: '186016',
        albumName: '叶惠美',
        durationSec: 269,
      );
      const playlistItem = HubItemRecord(
        id: 'music_pl_1',
        kind: 'music',
        title: '深夜开车一起听',
        creator: '双人主题歌单',
        musicType: 'playlist',
        isCustomPlaylist: true,
        trackCount: 1,
        tracks: <HubMusicTrackEntry>[
          HubMusicTrackEntry(
            id: 'netease:186016',
            neteaseId: '186016',
            title: '晴天',
            artist: '周杰伦',
            durationSec: 269,
            addedBy: 'user',
          ),
        ],
      );
      api.hubItems = <HubItemSummary>[
        const HubItemSummary(
          item: songItem,
          userParticipant: HubParticipantRecord(
            itemId: 'music_song_1',
            actor: 'user',
            status: 'doing',
            progressUnit: 'plays',
            progressValue: 5,
            progressLabel: '听过 5 次',
          ),
        ),
        const HubItemSummary(
          item: playlistItem,
          userParticipant: HubParticipantRecord(
            itemId: 'music_pl_1',
            actor: 'user',
            status: 'doing',
          ),
        ),
      ];
      api.hubDetails = <String, HubItemDetail>{
        'music_song_1': const HubItemDetail(
          item: songItem,
          userParticipant: HubParticipantRecord(
            itemId: 'music_song_1',
            actor: 'user',
            status: 'doing',
            progressUnit: 'plays',
            progressValue: 5,
            progressLabel: '听过 5 次',
          ),
        ),
        'music_pl_1': const HubItemDetail(
          item: playlistItem,
          userParticipant: HubParticipantRecord(
            itemId: 'music_pl_1',
            actor: 'user',
            status: 'doing',
          ),
        ),
      };
      api.hubLyricsByItem['music_song_1'] = const HubMusicLyricsView(
        itemId: 'music_song_1',
        neteaseId: '186016',
        lines: <HubMusicLyricLine>[
          HubMusicLyricLine(timeSec: 28, text: '故事的小黄花'),
          HubMusicLyricLine(timeSec: 32, text: '从出生那年就飘着'),
        ],
      );
      api.hubMusicSearchResults = const <HubMusicSearchCandidate>[
        HubMusicSearchCandidate(
          musicType: 'track',
          neteaseId: '25706282',
          title: '夜空中最亮的星',
          artist: '逃跑计划',
          album: '世界',
          durationSec: 252,
        ),
      ];

      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'MacBook',
        ),
      );
      final controller = AppController(
        api: api,
        storage: storage,
        musicBridge: musicBridge,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: ShelfPage(controller: controller),
        ),
      );
      await tester.pumpAndSettle();

      // 1. 切换到「音乐」标签，展示单曲与双人主题歌单，且隐藏 TMDB Key 按钮
      await tester.tap(find.byKey(const Key('hub_kind_tab_music')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('hub_tmdb_key_button')), findsNothing);
      expect(find.text('晴天'), findsOneWidget);
      expect(find.text('深夜开车一起听'), findsOneWidget);
      expect(find.textContaining('我：常听 · 听过 5 次'), findsOneWidget);

      // 2. Spec 12 §3.2：单曲点击卡片主体直接播放，直达原生播放器出声
      await tester.tap(find.byKey(const Key('hub_item_card_music_song_1')));
      await tester.pumpAndSettle();
      expect(api.hubPlayMusicCalls, 1);
      expect(api.lastPlayedHubItemId, 'music_song_1');
      expect(musicBridge.playCalls.length, 1);

      // 3. 点击右侧详情小图标进入单曲详情，展开歌词可见歌词行
      await tester.tap(find.byKey(const Key('hub_music_detail_music_song_1')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('hub_music_lyrics_section')), findsOneWidget);
      await tester.tap(find.byKey(const Key('hub_toggle_lyrics_button')));
      await tester.pumpAndSettle();
      expect(find.text('故事的小黄花'), findsOneWidget);

      // 返回列表并进入双人主题歌单详情，添歌 & 删歌
      await tester.pageBack();
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('hub_item_card_music_pl_1')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('hub_music_tracks_section')), findsOneWidget);
      await tester.tap(find.byKey(const Key('hub_playlist_add_track_button')));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byKey(const Key('playlist_add_track_input')),
        '夜空中最亮的星',
      );
      await tester.tap(find.byKey(const Key('playlist_add_track_search_btn')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('playlist_pick_track_25706282')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('hub_track_row_25706282')), findsOneWidget);

      // 移除刚添加的曲目
      await tester.tap(find.byKey(const Key('hub_track_remove_25706282')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('hub_track_row_25706282')), findsNothing);
    },
  );

  testWidgets(
    '架子 Phase 1b 审查回归：播无歌词曲目不被同源 SSE 中止、关闭搜歌弹窗不抛异常、音乐编辑资料文案区分',
    (tester) async {
      final parseGate = Completer<MusicTrackView>();
      final searchGate = Completer<List<HubMusicSearchCandidate>>();
      final api = _DelayedHubMusicApiClient(searchGate: searchGate);
      final musicBridge = _FakeMusicBridge();
      const songA = MusicTrackView(
        id: 'netease:111',
        source: 'netease',
        externalId: '111',
        title: '旧曲',
        artist: '甲',
        streamUrl: 'https://m8.music.126.net/a.mp3',
        lrcText: '[00:01.00]旧词',
      );
      const songBHub = HubItemRecord(
        id: 'music_b',
        kind: 'music',
        title: '无词纯音乐',
        creator: '乙',
        musicType: 'track',
        neteaseId: '222',
      );
      api.hubItems = const <HubItemSummary>[
        HubItemSummary(item: songBHub),
      ];
      api.hubDetails = const <String, HubItemDetail>{
        'music_b': HubItemDetail(item: songBHub),
      };
      api.musicParseOverride = (trackId) => parseGate.future;

      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'MacBook',
        ),
      );
      final controller = AppController(
        api: api,
        storage: storage,
        musicBridge: musicBridge,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();

      // 1. 先让 A 曲处于本端播放中（_localPlaying=true, _loadedTrackAudioId=netease:111）
      await controller.musicController.playTrack(songA);
      expect(musicBridge.playCalls.length, 1);

      // 2. 从架子点播 B 曲（无 lrcText -> 进入 parseMusicTrack 等待态），期间同源 SSE 回流
      final playFuture = controller.playHubMusicItem('music_b');
      await tester.pump();
      api.emitSse('music.updated', <String, Object?>{
        'state': <String, Object?>{
          'soundTrackMode': 'music',
          'isPlaying': true,
          'emitter': 'client',
          'updatedAt': DateTime.now().millisecondsSinceEpoch,
          'currentTrack': <String, Object?>{
            'id': 'netease:222',
            'source': 'netease',
            'title': '无词纯音乐',
            'artist': '乙',
            'streamUrl': 'https://m8.music.126.net/b.mp3',
          },
          'queue': <Object?>[],
        },
      });
      await tester.pump();

      parseGate.complete(
        const MusicTrackView(
          id: 'netease:222',
          source: 'netease',
          externalId: '222',
          title: '无词纯音乐',
          artist: '乙',
          streamUrl: 'https://m8.music.126.net/b.mp3',
        ),
      );
      await playFuture;
      expect(musicBridge.playCalls.length, 2);
      expect(musicBridge.playCalls.last['title'], '无词纯音乐');

      // 3. 音乐详情页编辑资料文案应展示音乐专属标签而非「片名/导演/TMDB」
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: ShelfPage(controller: controller),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('hub_kind_tab_music')));
      await tester.pumpAndSettle();

      // 4. 在「添加音乐」弹窗搜歌途中点关闭，请求完成后不应抛 setState after dispose
      await tester.tap(find.byKey(const Key('add_hub_item_button')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('add_music_search_input')), '纯音乐');
      await tester.tap(find.byKey(const Key('add_music_search_button')));
      await tester.pump();
      await tester.tap(find.text('关闭'));
      await tester.pumpAndSettle();
      searchGate.complete(const <HubMusicSearchCandidate>[]);
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);

      // 5. 点右侧详情小图标进详情页打开编辑资料弹窗校验音乐文案
      await tester.tap(find.byKey(const Key('hub_music_detail_music_b')));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(PopupMenuButton<String>));
      await tester.pumpAndSettle();
      await tester.tap(find.text('编辑资料'));
      await tester.pumpAndSettle();
      expect(find.text('编辑音乐资料'), findsOneWidget);
      expect(find.text('歌手 / 创建者'), findsOneWidget);
      expect(find.text('片名'), findsNothing);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
    },
  );

  testWidgets(
    'Spec 11 Phase 3：设置页展示三层能力徽章、一键探测多模态并在弹窗标出协议受限与中转静默丢块诊断',
    (tester) async {
      await tester.binding.setSurfaceSize(const Size(1200, 820));
      addTearDown(() => tester.binding.setSurfaceSize(null));

      final api = FakePsyberApiClient()
        ..discoveredModels = const <DiscoveredModelView>[
          DiscoveredModelView(
            id: 'gpt-4o',
            name: 'GPT-4o',
            provider: 'openai',
            contextWindow: 128000,
            maxTokens: 16384,
            inputModalities: ['text', 'image'],
            resolvedCapabilities: ResolvedCapabilitiesView(
              providerId: 'openai',
              modelId: 'gpt-4o',
              api: 'openai-responses',
              image: ModalityCapabilityView(
                status: 'supported',
                source: 'probe',
                verdict: 'pass',
              ),
              audio: ModalityCapabilityView(
                status: 'unsupported',
                source: 'probe',
                verdict: 'silently_dropped',
                reason: '网关返回 HTTP 200 但回复未识别出音频内容，疑似未透传 input_audio',
              ),
              video: ModalityCapabilityView(
                status: 'unsupported',
                source: 'code_limit',
                reason: 'openai-responses 路线暂不支持原生视频输入，自动走抽帧降级',
              ),
            ),
          ),
        ]
        ..nextLlmTestResult = const LlmTestResult(
          ok: true,
          latencyMs: 640,
          capabilities: {
            'text': ProbeCapabilityResult(status: 'supported', source: 'probe', verdict: 'pass'),
            'image': ProbeCapabilityResult(status: 'supported', source: 'probe', verdict: 'pass'),
            'audio': ProbeCapabilityResult(
              status: 'unsupported',
              source: 'probe',
              verdict: 'silently_dropped',
              detail: '网关返回 HTTP 200 但回复未识别出音频内容，疑似未透传 input_audio',
            ),
            'video': ProbeCapabilityResult(
              status: 'unsupported',
              source: 'code_limit',
              detail: 'openai-responses 路线暂不支持原生视频输入，自动走抽帧降级',
            ),
          },
        );
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://localhost:3721',
          token: 'demo-session-value',
          deviceId: 'dev-1',
          instanceId: 'inst-test-001',
          deviceName: 'MacBook',
        ),
      );
      final controller = AppController(
        api: api,
        storage: storage,
      );
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });
      await controller.initialize();
      await controller.loadSettings();

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: SettingsPanelContent(
              controller: controller,
              onClose: () {},
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 切到「模型服务商」页，拉取能力信息并核对「图✓ / 音✕」徽章
      await tester.tap(find.byKey(const Key('settings_nav_modelProviders')));
      await tester.pumpAndSettle();

      await tester.tap(find.text('拉取能力信息'));
      await tester.pumpAndSettle();
      expect(find.text('图✓'), findsOneWidget);
      expect(find.text('音✕'), findsOneWidget);

      // 点击服务商级「探测图/音能力」应发出带 probe 的 /llm/test 请求并展示静默丢块诊断
      await tester.tap(find.byKey(const Key('probe_provider_capabilities_button')));
      await tester.pumpAndSettle();
      expect(api.llmTestProbeCalls, isNotEmpty);
      expect(api.llmTestProbeCalls.last, containsAll(['text', 'image', 'audio', 'video']));
      expect(find.textContaining('疑似未透传 input_audio'), findsWidgets);

      // 点击模型芯片打开配置弹窗：显示多模态探针状态与协议受限提示，支持弹窗内重测
      await tester.tap(find.text('gpt-4o').first);
      await tester.pumpAndSettle();
      expect(find.text('多模态能力实测（探针）'), findsOneWidget);
      expect(find.textContaining('协议不支持'), findsWidgets);
      await tester.tap(find.byKey(const Key('probe_model_capabilities_button')));
      await tester.pumpAndSettle();
      expect(api.llmTestProbeCalls.length, 2);
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
    },
  );

  testWidgets(
    'macOS 桌面端并发 connectAndSync 与 onAppPaused 竞态不泄漏重复 SSE 订阅，流式输出不重复拼接',
    variant: TargetPlatformVariant.only(TargetPlatform.macOS),
    (tester) async {
      final api = _MultiStreamFakeApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://127.0.0.1:3721',
          token: 'tok-sse-race',
          deviceId: 'dev-mac-1',
          instanceId: 'inst-test-001',
          deviceName: 'Mac',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await controller.connectAndSync();
      expect(api.activeControllers.length, 1);

      // 场景 1：connectAndSync 挂在 await checkHealth 时触发桌面端 onAppPaused（切后台流）
      final gate1 = Completer<HealthInfo>();
      api.checkHealthHandler = (_) => gate1.future;
      final staleConnect = controller.connectAndSync();
      await tester.pump();

      controller.onAppPaused();
      expect(api.activeControllers.length, 1);

      gate1.complete(
        const HealthInfo(
          ok: true,
          version: '0.1.0',
          instanceId: 'inst-test-001',
          serverTimeMs: 1795046400000,
        ),
      );
      await staleConnect;
      expect(api.activeControllers.length, 1);

      // 场景 2：两次 connectAndSync 并发重叠，先发起的慢请求后完成时必须丢弃，不得再开第二条 SSE
      final gate2 = Completer<HealthInfo>();
      var calls = 0;
      api.checkHealthHandler = (_) {
        calls += 1;
        if (calls == 1) return gate2.future;
        return Future<HealthInfo>.value(
          const HealthInfo(
            ok: true,
            version: '0.1.0',
            instanceId: 'inst-test-001',
            serverTimeMs: 1795046400000,
          ),
        );
      };
      final slowConnect = controller.connectAndSync();
      await tester.pump();
      await controller.connectAndSync();
      expect(api.activeControllers.length, 1);

      gate2.complete(
        const HealthInfo(
          ok: true,
          version: '0.1.0',
          instanceId: 'inst-test-001',
          serverTimeMs: 1795046400000,
        ),
      );
      await slowConnect;
      expect(api.activeControllers.length, 1);

      // 向所有未取消的 SSE 订阅广播流式分片，验证文本只拼接一次
      api.broadcastToAllOpenStreams(
        'turn.start',
        {'turnId': 'turn_race_1', 'mode': 'chat'},
        id: '100',
      );
      api.broadcastToAllOpenStreams(
        'turn.text',
        {'turnId': 'turn_race_1', 'delta': '哈哈'},
        id: '101',
      );
      api.broadcastToAllOpenStreams(
        'turn.text',
        {'turnId': 'turn_race_1', 'delta': '这口快乐肥宅水'},
        id: '102',
      );
      expect(controller.activeTurnNotifier.value?.text, '哈哈这口快乐肥宅水');
    },
  );

  test('SSE 帧按单调递增数字 id 去重，且 sync.reset 后允许重新从较小序号接收', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3721',
        token: 'tok-sse-dedup',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();
    api.emitSse('turn.start', {'turnId': 'turn_dedup_1', 'mode': 'chat'}, id: '10');
    api.emitSse('turn.text', {'turnId': 'turn_dedup_1', 'delta': '你好'}, id: '11');
    // 重复 id 与更小 id 的帧必须被丢弃
    api.emitSse('turn.text', {'turnId': 'turn_dedup_1', 'delta': '你好'}, id: '11');
    api.emitSse('turn.text', {'turnId': 'turn_dedup_1', 'delta': '旧消息'}, id: '9');
    expect(controller.activeTurnNotifier.value?.text, '你好');

    api.emitSse('turn.text', {'turnId': 'turn_dedup_1', 'delta': '，世界'}, id: '12');
    expect(controller.activeTurnNotifier.value?.text, '你好，世界');

    // 服务端重启发送 sync.reset 后，允许从重置后的新序号继续接收
    api.emitSse('sync.reset', {'latestStreamSeq': 0});
    api.emitSse('turn.text', {'turnId': 'turn_dedup_1', 'delta': '！'}, id: '1');
    expect(controller.activeTurnNotifier.value?.text, '你好，世界！');
  });

  testWidgets(
    '手机端发送消息后清空输入框并立刻收起为单行胶囊，回复中保留停止按钮且不遮挡正在回复占位',
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
    (tester) async {
      tester.view.physicalSize = const Size(393, 852);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);

      final api = FakePsyberApiClient();
      final storage = MemorySessionStorage(
        const ConnectionProfile(
          baseUrl: 'http://127.0.0.1:3721',
          token: 'tok-mobile-pill',
          deviceId: 'dev-ios-1',
          instanceId: 'inst-test-001',
          deviceName: 'iPhone',
        ),
      );
      final controller = AppController(api: api, storage: storage);
      addTearDown(() async {
        await api.closeStream();
        controller.dispose();
      });

      await controller.initialize();
      await controller.connectAndSync();
      await tester.pumpWidget(PsyberApp(controller: controller));
      await tester.pumpAndSettle();

      // 初始空输入为单行胶囊
      final initialField = tester.widget<TextField>(find.byKey(const Key('chat_input_field')));
      expect(initialField.minLines, 1);
      expect(initialField.maxLines, 1);

      // 聚焦输入时展开为多行输入台
      await tester.enterText(find.byKey(const Key('chat_input_field')), '晚上吃什么');
      await tester.pump();
      final expandedField = tester.widget<TextField>(find.byKey(const Key('chat_input_field')));
      expect(expandedField.minLines, 2);

      // 发送并进入回复中：输入框清空后应立刻收起回单行胶囊，且右侧显示停止按钮、列表展示正在回复占位
      await tester.tap(find.byKey(const Key('chat_send_button')));
      await tester.pumpAndSettle();
      api.emitSse('turn.start', {'turnId': 'turn_mobile_1', 'mode': 'chat'}, id: '1');
      await tester.pump();

      final replyingField = tester.widget<TextField>(find.byKey(const Key('chat_input_field')));
      expect(replyingField.minLines, 1);
      expect(replyingField.maxLines, 1);
      expect(find.byKey(const Key('chat_stop_button')), findsOneWidget);
      expect(find.byKey(const Key('streaming_replying_placeholder')), findsOneWidget);
    },
  );

  test('sendMessage 支持仅包含原始视频（无关键帧）的 VideoClipInfo', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3721',
        token: 'tok-raw-video-only',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();
    final res = await controller.sendMessage(
      '',
      videoClip: const VideoClipInfo(
        durationSec: 8.5,
        frameHashes: <String>[],
        mediaHash: 'raw_video_hash_only_1',
        mimeType: 'video/mp4',
      ),
    );
    expect(res, isNotNull);
    expect(res!.message.videoClip?.mediaHash, 'raw_video_hash_only_1');
    expect(res.message.videoClip?.frameHashes, isEmpty);
  });

  test('sync.reset 缺少 latestStreamSeq 时也会清空去重序号并接收后续帧', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3721',
        token: 'tok-sync-reset-null',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();
    api.emitSse('turn.start', {'turnId': 'turn_reset_1', 'mode': 'chat'}, id: '20');
    api.emitSse('turn.text', {'turnId': 'turn_reset_1', 'delta': '前半段'}, id: '21');
    expect(controller.activeTurnNotifier.value?.text, '前半段');

    // sync.reset 不携带 latestStreamSeq 时也必须清空 _lastStreamSeq
    api.emitSse('sync.reset', const <String, dynamic>{});
    api.emitSse('turn.text', {'turnId': 'turn_reset_1', 'delta': '后半段'}, id: '1');
    expect(controller.activeTurnNotifier.value?.text, '前半段后半段');
  });

  test('SSE 连接在 connecting 态收到帧后立刻收敛为 connected', () async {
    final api = FakePsyberApiClient();
    final storage = MemorySessionStorage(
      const ConnectionProfile(
        baseUrl: 'http://127.0.0.1:3721',
        token: 'tok-sse-connecting-recover',
        deviceId: 'dev-1',
        instanceId: 'inst-test-001',
        deviceName: 'Mac',
      ),
    );
    final controller = AppController(api: api, storage: storage);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await controller.initialize();
    await controller.connectAndSync();
    controller.connectionNotifier.value = ConnectionPhase.connecting;

    api.emitSse('ping', const <String, dynamic>{}, id: '5');
    expect(controller.connectionNotifier.value, ConnectionPhase.connected);
    expect(controller.showReconnectingHintNotifier.value, isFalse);
  });
}

class _MultiStreamFakeApiClient extends FakePsyberApiClient {
  final Set<StreamController<SseEventFrame>> activeControllers =
      <StreamController<SseEventFrame>>{};

  @override
  Stream<SseEventFrame> openEventStream(
    ConnectionProfile profile, {
    required bool foreground,
    String? lastEventId,
  }) {
    streamOpenCount += 1;
    lastOpenedEventId = lastEventId;
    late final StreamController<SseEventFrame> controller;
    controller = StreamController<SseEventFrame>(
      sync: true,
      onCancel: () {
        activeControllers.remove(controller);
      },
    );
    activeControllers.add(controller);
    return controller.stream;
  }

  void broadcastToAllOpenStreams(
    String event,
    Map<String, dynamic> data, {
    String? id,
  }) {
    final frame = SseEventFrame(event: event, data: data, id: id);
    for (final c in activeControllers.toList(growable: false)) {
      if (!c.isClosed) {
        c.add(frame);
      }
    }
  }

  @override
  Future<void> closeStream() async {
    final copy = activeControllers.toList(growable: false);
    activeControllers.clear();
    for (final c in copy) {
      if (!c.isClosed) {
        await c.close();
      }
    }
    await super.closeStream();
  }
}

class _DelayedHubMusicApiClient extends FakePsyberApiClient {
  _DelayedHubMusicApiClient({required this.searchGate});

  final Completer<List<HubMusicSearchCandidate>> searchGate;

  @override
  Future<List<HubMusicSearchCandidate>> searchHubMusic(
    ConnectionProfile profile,
    String query, {
    String type = 'track',
    int limit = 15,
  }) {
    return searchGate.future;
  }

  @override
  Future<MusicPlaybackStateView> playHubMusicItem(
    ConnectionProfile profile,
    String itemId, {
    String? trackId,
  }) async {
    const track = MusicTrackView(
      id: 'netease:222',
      source: 'netease',
      externalId: '222',
      title: '无词纯音乐',
      artist: '乙',
      streamUrl: 'https://m8.music.126.net/b.mp3',
    );
    return MusicPlaybackStateView(
      soundTrackMode: 'music',
      isPlaying: true,
      currentTrack: track,
      queue: const <MusicTrackView>[track],
      emitter: 'client',
      updatedAt: DateTime.now().millisecondsSinceEpoch,
    );
  }
}

class _FakeTranslationBridge implements TranslationBridge {
  _FakeTranslationBridge({this.responses = const <String, String>{}});

  final Map<String, String> responses;
  int callCount = 0;

  @override
  bool get isSupported => true;

  @override
  Future<String> translate(String text, {String targetLocale = 'zh-Hans'}) async {
    callCount += 1;
    return responses[text] ?? '译：$text';
  }
}

class _FakePerceptionBridge implements PerceptionPlatformBridge {
  _FakePerceptionBridge({
    this.nextSample,
    this.desktopSamplingSupported = true,
    this.iosGeofenceSupported = false,
    this.platform = 'macos',
  });

  NativeDesktopPerceptionSample? nextSample;
  final bool desktopSamplingSupported;
  final bool iosGeofenceSupported;
  final String platform;
  final List<Map<String, Object?>> syncedIosConfigs = <Map<String, Object?>>[];
  final List<IosGeofenceItem> _geofences = <IosGeofenceItem>[];
  String authorization = 'whenInUse';

  @override
  bool get supportsDesktopSampling => desktopSamplingSupported;

  @override
  bool get supportsIosGeofence => iosGeofenceSupported;

  @override
  String get platformLabel => platform;

  @override
  Future<NativeDesktopPerceptionSample?> sampleDesktop() async => nextSample;

  @override
  Future<String?> getTimeZone() async => nextSample?.timezone;

  @override
  Future<void> syncIosNativeConfig({
    required String? baseUrl,
    List<String> backupUrls = const <String>[],
    required String? token,
    required bool placeEnabled,
    required bool ambientEnabled,
  }) async {
    syncedIosConfigs.add(<String, Object?>{
      'baseUrl': baseUrl,
      'backupUrls': backupUrls,
      'token': token,
      'placeEnabled': placeEnabled,
      'ambientEnabled': ambientEnabled,
    });
  }

  @override
  Future<IosGeofenceState?> getIosGeofenceState() async => IosGeofenceState(
        authorization: authorization,
        monitoringSupported: true,
        geofences: List<IosGeofenceItem>.from(_geofences),
      );

  @override
  Future<IosGeofenceActionResult> markCurrentPlaceAsGeofence({
    required String value,
    required String label,
    int radiusMeters = 150,
  }) async {
    final id = 'psyber.place.${value.toLowerCase()}';
    _geofences.removeWhere((f) => f.id == id);
    _geofences.add(
      IosGeofenceItem(
        id: id,
        value: value.toLowerCase(),
        label: label,
        radiusMeters: radiusMeters,
      ),
    );
    return IosGeofenceActionResult(
      ok: true,
      state: await getIosGeofenceState(),
    );
  }

  @override
  Future<IosGeofenceState?> removeIosGeofence(String id) async {
    _geofences.removeWhere((f) => f.id == id);
    return getIosGeofenceState();
  }

  @override
  Future<IosGeofenceState?> clearIosGeofences() async {
    _geofences.clear();
    return getIosGeofenceState();
  }
}

class _FakeVoiceBridge implements VoiceBridge {
  final StreamController<VoiceRecordingUpdate> _updates =
      StreamController<VoiceRecordingUpdate>.broadcast();
  @override
  final ValueNotifier<VoicePlaybackState?> playbackNotifier =
      ValueNotifier<VoicePlaybackState?>(null);

  int startCount = 0;
  int cancelCount = 0;
  String? lastLocale;
  VoiceRecordingResult? nextResult;

  @override
  bool get isSupported => true;

  @override
  Stream<VoiceRecordingUpdate> get updates => _updates.stream;

  void emitUpdate(VoiceRecordingUpdate update) => _updates.add(update);

  @override
  Future<VoicePermissionStatus> checkPermission() async =>
      const VoicePermissionStatus(micGranted: true, speechGranted: true);

  @override
  Future<VoicePermissionStatus> requestPermission() async =>
      const VoicePermissionStatus(micGranted: true, speechGranted: true);

  @override
  Future<void> startRecording({String? locale}) async {
    startCount += 1;
    lastLocale = locale;
  }

  @override
  Future<void> switchLocale(String locale) async {
    lastLocale = locale;
  }

  @override
  Future<VoiceRecordingResult?> stopRecording() async => nextResult;

  @override
  Future<void> cancelRecording() async {
    cancelCount += 1;
  }

  @override
  Future<void> playAudio({
    required String id,
    required String url,
    required String token,
  }) async {
    playbackNotifier.value = VoicePlaybackState(
      id: id,
      playing: true,
      positionSec: 0,
      durationSec: 4.5,
    );
  }

  @override
  Future<void> stopAudio() async {
    playbackNotifier.value = null;
  }

  void dispose() {
    unawaited(_updates.close());
    playbackNotifier.dispose();
  }
}

class _FakeLanDiscoveryService implements LanDiscoveryService {
  const _FakeLanDiscoveryService(this.servers);
  final List<DiscoveredServer> servers;

  @override
  Future<List<DiscoveredServer>> discover({
    Duration timeout = const Duration(milliseconds: 1400),
  }) async =>
      servers;
}

class _PaginatedFakeApiClient extends FakePsyberApiClient {
  final List<TimelineItem> latestItems = [
    const TimelineItem(
      id: 'ev_2',
      seq: 2,
      sessionId: 'sess_1',
      role: 'user',
      kind: 'chat',
      content: '第二条消息',
      createdAt: 1795046402000,
    ),
  ];

  @override
  Future<HistoryPage> getHistory(
    ConnectionProfile profile, {
    String? beforeId,
    int limit = 50,
  }) async {
    if (beforeId == 'ev_2') {
      return const HistoryPage(
        items: [
          TimelineItem(
            id: 'ev_1',
            seq: 1,
            sessionId: 'sess_1',
            role: 'user',
            kind: 'chat',
            content: '第一条旧消息',
            createdAt: 1795046401000,
          ),
        ],
        hasMore: false,
        latestEventSeq: 2,
      );
    }
    return HistoryPage(
      items: List<TimelineItem>.from(latestItems),
      hasMore: true,
      nextBefore: 'ev_2',
      latestEventSeq: latestItems.last.seq,
    );
  }
}

class _DeskFailPerceptionApiClient extends FakePsyberApiClient {
  @override
  Future<void> reportPerception(
    ConnectionProfile profile,
    Map<String, dynamic> payload,
  ) async {
    if (payload['sensor'] == 'desk') {
      throw const ApiException(
        statusCode: 500,
        code: 'TEMP_ERROR',
        message: 'simulated desk failure',
      );
    }
    return super.reportPerception(profile, payload);
  }
}

class _FakeMusicBridge implements MusicPlatformBridge {
  void Function(Map<String, dynamic> event)? _handler;
  final List<Map<String, Object?>> playCalls = <Map<String, Object?>>[];
  final List<String> noiseCalls = <String>[];
  int pauseCount = 0;
  int resumeCount = 0;
  int stopCount = 0;

  @override
  void setEventHandler(void Function(Map<String, dynamic> event)? handler) {
    _handler = handler;
  }

  void emitNative(Map<String, dynamic> event) {
    _handler?.call(event);
  }

  @override
  Future<void> playTrack({
    required String url,
    String? token,
    required String title,
    required String artist,
    String? album,
    String? coverUrl,
    double positionSec = 0,
    double durationSec = 0,
    bool isPodcast = false,
    bool canLike = false,
    bool isLiked = false,
  }) async {
    playCalls.add({
      'url': url,
      'token': token,
      'title': title,
      'artist': artist,
      'album': album,
      'coverUrl': coverUrl,
      'positionSec': positionSec,
      'durationSec': durationSec,
      'isPodcast': isPodcast,
      'canLike': canLike,
      'isLiked': isLiked,
    });
  }

  @override
  Future<void> startNoise(String track) async {
    noiseCalls.add(track);
  }

  @override
  Future<void> pause() async {
    pauseCount += 1;
  }

  @override
  Future<void> resume() async {
    resumeCount += 1;
  }

  @override
  Future<void> seek(double positionSec) async {}

  @override
  Future<void> setPlaybackRate(double rate) async {}

  @override
  Future<void> setVolume(double volume) async {}

  @override
  Future<void> seekBy(double deltaSec) async {}

  @override
  Future<void> stop() async {
    stopCount += 1;
  }

  @override
  Future<void> updateLikeState({
    required bool canLike,
    required bool isLiked,
  }) async {}

  @override
  Future<void> updateMetadata({
    required String title,
    required String artist,
    String? album,
    String? coverUrl,
    double positionSec = 0,
    double durationSec = 0,
    bool isPlaying = false,
  }) async {}
}
