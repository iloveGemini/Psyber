import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/desktop/cinema_overlay_bridge.dart';
import 'package:psyber_app/core/media/desktop_media.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart';
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/chat/widgets/app_drawers.dart';
import 'package:psyber_app/features/hub/hub_models.dart';
import 'package:psyber_app/features/hub/living_space_pages.dart';
import 'package:psyber_app/features/hub/shelf_detail_page.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart';

class _TestOverlayBridge implements CinemaOverlayBridge {
  int showCount = 0;
  int hideCount = 0;

  @override
  bool get isSupported => true;

  @override
  void setCallbacks({
    Future<void> Function(String text)? onSendMessage,
    Future<void> Function()? onToggleVoice,
    Future<void> Function()? onStopVoiceAndSend,
    Future<void> Function()? onCancelVoice,
    Future<void> Function()? onCaptureCinemaAudio,
    Future<void> Function()? onClearPendingCinemaAudio,
    Future<void> Function()? onCloseOverlay,
    Future<void> Function()? onBringMainWindowToFront,
  }) {}

  @override
  Future<CinemaOverlayShowResult> showOverlay(Map<String, dynamic> state) async {
    showCount += 1;
    return const CinemaOverlayShowResult(
      ok: true,
      hotkeyRegistered: true,
      hotkeyLabel: '⌥ Space',
    );
  }

  @override
  Future<void> updateState(Map<String, dynamic> state) async {}

  @override
  Future<void> hideOverlay() async {
    hideCount += 1;
  }
}

Future<AppController> _createController(
  FakePsyberApiClient api, {
  CinemaOverlayBridge? overlayBridge,
}) async {
  final storage = MemorySessionStorage();
  await storage.save(
    const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:3721',
      token: 'tok-test',
      instanceId: 'inst-test',
      deviceId: 'dev-test',
      deviceName: 'Test Mac',
    ),
  );
  final controller = AppController(
    api: api,
    storage: storage,
    cinemaOverlayBridge: overlayBridge,
  );
  await controller.initialize();
  return controller;
}

class _RejectingPatchApiClient extends FakePsyberApiClient {
  String? rejectMessage;

  @override
  Future<HubItemRecord> patchHubItem(
    ConnectionProfile profile,
    String itemId,
    Map<String, Object?> patch,
  ) async {
    if (rejectMessage != null) {
      throw ApiException(
        statusCode: 400,
        code: 'INVALID_WATCH_SOURCE_URL',
        message: rejectMessage!,
      );
    }
    return super.patchHubItem(profile, itemId, patch);
  }
}

class _StartFailingCinemaApiClient extends FakePsyberApiClient {
  String? startError;

  @override
  Future<CinemaStartResult> startCinemaActivity(
    ConnectionProfile profile, {
    String? title,
    String mode = 'together',
  }) async {
    if (startError != null) {
      throw ApiException(statusCode: 500, code: 'CINEMA_FAIL', message: startError!);
    }
    return super.startCinemaActivity(profile, title: title, mode: mode);
  }
}

void main() {
  tearDown(() {
    DesktopMediaBridge.openAppByBundleIdOverride = null;
    DesktopMediaBridge.openExternalUrlOverride = null;
    DesktopMediaBridge.openIinaUrlOverride = null;
  });

  group('Spec 12 Phase 3 · 观看来源跨端原生拉起（launchWatchSource）', () {
    test('macOS 优先按 bundleId 拉起原生视频 App；未安装时回退手填链接或提示', () async {
      final launchedBundles = <String>[];
      final launchedUrls = <String>[];
      DesktopMediaBridge.openAppByBundleIdOverride = (bundleId) async {
        launchedBundles.add(bundleId);
        if (bundleId == 'com.youku.mac') {
          return const OpenAppResult(ok: true, appName: '优酷');
        }
        return const OpenAppResult(ok: false, reason: 'not_installed');
      };
      DesktopMediaBridge.openExternalUrlOverride = (url) async {
        launchedUrls.add(url);
        return true;
      };

      final okRes = await DesktopMediaBridge.launchWatchSource(
        appName: '优酷',
        bundleId: 'com.youku.mac',
        url: 'https://v.youku.com/v_show/id_123',
        platformOverride: TargetPlatform.macOS,
      );
      expect(okRes.ok, isTrue);
      expect(launchedBundles, ['com.youku.mac']);
      expect(launchedUrls, isEmpty);

      final fallbackRes = await DesktopMediaBridge.launchWatchSource(
        appName: '爱奇艺',
        bundleId: 'com.iqiyi.player',
        url: 'https://www.iqiyi.com/v_123',
        platformOverride: TargetPlatform.macOS,
      );
      expect(fallbackRes.ok, isTrue);
      expect(launchedUrls, ['https://www.iqiyi.com/v_123']);

      final missingRes = await DesktopMediaBridge.launchWatchSource(
        appName: '爱奇艺',
        bundleId: 'com.iqiyi.player',
        platformOverride: TargetPlatform.macOS,
      );
      expect(missingRes.ok, isFalse);
      expect(missingRes.message, contains('未在本机找到「爱奇艺」'));
    });

    test('移动端有链接走外部链接；仅桌面 bundleId 时按 Spec 12 轻提示', () async {
      final launchedUrls = <String>[];
      DesktopMediaBridge.openExternalUrlOverride = (url) async {
        launchedUrls.add(url);
        return true;
      };

      final urlRes = await DesktopMediaBridge.launchWatchSource(
        appName: '优酷',
        bundleId: 'com.youku.mac',
        url: 'https://v.youku.com/v_show/id_456',
        platformOverride: TargetPlatform.iOS,
      );
      expect(urlRes.ok, isTrue);
      expect(launchedUrls, ['https://v.youku.com/v_show/id_456']);

      final desktopOnlyRes = await DesktopMediaBridge.launchWatchSource(
        appName: '优酷',
        bundleId: 'com.youku.mac',
        platformOverride: TargetPlatform.iOS,
      );
      expect(desktopOnlyRes.ok, isFalse);
      expect(desktopOnlyRes.message, '该来源为桌面端应用，可补充链接以在移动端拉起');
    });
  });

  group('Spec 12 Phase 3 · 影院控制台、独看悬浮窗隔离与卡片/最近活动一键续看', () {
    testWidgets('影院页支持开启独看记录、热切换一起看与片单卡片继续观看拉起', (tester) async {
      debugDefaultTargetPlatformOverride = TargetPlatform.macOS;
      addTearDown(() => debugDefaultTargetPlatformOverride = null);
      final api = FakePsyberApiClient();
      final launchedBundles = <String>[];
      DesktopMediaBridge.openAppByBundleIdOverride = (bundleId) async {
        launchedBundles.add(bundleId);
        return const OpenAppResult(ok: true, appName: '优酷');
      };

      const item = HubItemRecord(
        id: 'screen-1',
        kind: 'screen',
        title: '三体',
        mediaType: 'tv',
        watchSource: HubWatchSource(
          kind: 'app',
          appName: '优酷',
          bundleId: 'com.youku.mac',
        ),
      );
      api.hubItems.add(
        const HubItemSummary(
          item: item,
          userParticipant: HubParticipantRecord(
            itemId: 'screen-1',
            actor: 'user',
            status: 'doing',
            mode: 'solo',
            progressValue: 10000,
            progressLabel: '第 1 集',
          ),
        ),
      );

      final overlayBridge = _TestOverlayBridge();
      final controller = await _createController(api, overlayBridge: overlayBridge);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: CinemaPage(
              controller: controller,
              embedded: true,
              isWide: true,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 控制台空闲态展示双模式按钮，片单卡片展示「继续观看」与「+1 集」
      expect(find.byKey(const Key('cinema_console_start_solo_button')), findsOneWidget);
      expect(find.byKey(const Key('cinema_console_start_together_button')), findsOneWidget);
      expect(find.byKey(const Key('hub_screen_watch_screen-1')), findsOneWidget);
      expect(find.byKey(const Key('hub_screen_next_ep_screen-1')), findsOneWidget);

      // 点击「继续观看」触发 macOS 原生 bundleId 拉起
      await tester.tap(find.byKey(const Key('hub_screen_watch_screen-1')));
      await tester.pump();
      expect(launchedBundles, ['com.youku.mac']);

      // 点击「开始独看记录」
      await tester.tap(find.byKey(const Key('cinema_console_start_solo_button')));
      await tester.pumpAndSettle();
      expect(api.startedCinemaModes, ['solo']);
      expect(find.text('独看记录中'), findsOneWidget);
      expect(find.byKey(const Key('cinema_console_overlay_button')), findsNothing);

      // 独看模式下 CinemaOverlayCoordinator 禁止开启悬浮窗
      final overlayOpened = await controller.cinemaOverlay.setEnabled(true);
      expect(overlayOpened, isFalse);
      expect(overlayBridge.showCount, 0);

      // 热切换 solo -> together
      await tester.tap(find.byKey(const Key('cinema_console_switch_mode_button')));
      await tester.pumpAndSettle();
      expect(api.switchedCinemaWatchModes, ['together']);
      expect(find.text('一起看中'), findsOneWidget);
      expect(find.byKey(const Key('cinema_console_overlay_button')), findsOneWidget);

      // 一起看可开启悬浮窗；再热降级为独看时自动关闭悬浮窗
      expect(await controller.cinemaOverlay.setEnabled(true), isTrue);
      expect(controller.cinemaOverlay.activeNotifier.value, isTrue);
      await tester.tap(find.byKey(const Key('cinema_console_switch_mode_button')));
      await tester.pumpAndSettle();
      expect(api.switchedCinemaWatchModes, ['together', 'solo']);
      expect(controller.cinemaOverlay.activeNotifier.value, isFalse);
      expect(overlayBridge.hideCount, 1);
    });

    testWidgets('右抽屉最近活动在空闲态展示独看/一起看与最近在看双模式续看，并已收拢低频设置开关', (tester) async {
      debugDefaultTargetPlatformOverride = TargetPlatform.macOS;
      addTearDown(() => debugDefaultTargetPlatformOverride = null);
      final api = FakePsyberApiClient();
      final launchedBundles = <String>[];
      DesktopMediaBridge.openAppByBundleIdOverride = (bundleId) async {
        launchedBundles.add(bundleId);
        return const OpenAppResult(ok: true, appName: '哔哩哔哩');
      };

      const item = HubItemRecord(
        id: 'screen-2',
        kind: 'screen',
        title: '漫长的季节',
        mediaType: 'tv',
        watchSource: HubWatchSource(
          kind: 'app',
          appName: '哔哩哔哩',
          bundleId: 'com.bilibili.bilibiliPC',
        ),
      );
      api.hubItems.add(
        const HubItemSummary(
          item: item,
          userParticipant: HubParticipantRecord(
            itemId: 'screen-2',
            actor: 'user',
            status: 'doing',
            mode: 'solo',
          ),
        ),
      );

      final controller = await _createController(api, overlayBridge: _TestOverlayBridge());
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: SingleChildScrollView(
              child: ActivityCardBody(
                controller: controller,
                onAfterEnd: () {},
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 空闲态不展示低频开关，展示「继续观看《漫长的季节》」的「一起看 / 独看」与底部的手动开启入口
      expect(find.byKey(const Key('cinema_card_proactive_switch')), findsNothing);
      expect(find.byKey(const Key('cinema_card_audio_rewind_switch')), findsNothing);
      expect(find.byKey(const Key('cinema_card_more_menu_button')), findsOneWidget);
      expect(find.byKey(const Key('start_solo_activity_button')), findsOneWidget);
      expect(find.byKey(const Key('start_activity_button')), findsOneWidget);
      expect(find.byKey(const Key('recent_screen_quick_watch')), findsOneWidget);
      expect(find.byKey(const Key('recent_screen_watch_together_button')), findsOneWidget);
      expect(find.byKey(const Key('recent_screen_watch_solo_button')), findsOneWidget);

      // 点击「独看」同时拉起播放器并开启独看记录
      await tester.tap(find.byKey(const Key('recent_screen_watch_solo_button')));
      await tester.pumpAndSettle();
      expect(launchedBundles, ['com.bilibili.bilibiliPC']);
      expect(api.startedCinemaModes, ['solo']);
      expect(find.text('独看记录中'), findsOneWidget);
      expect(find.byKey(const Key('cinema_card_proactive_switch')), findsNothing);
      expect(find.byKey(const Key('cinema_card_overlay_switch')), findsNothing);
      expect(find.byKey(const Key('cinema_card_switch_watch_mode_button')), findsOneWidget);
    });

    testWidgets('最近活动快捷入口支持 OpenList 剧集选集与播放中一键下一集，保留当前模式', (tester) async {
      debugDefaultTargetPlatformOverride = TargetPlatform.macOS;
      addTearDown(() => debugDefaultTargetPlatformOverride = null);
      final api = FakePsyberApiClient();
      final launchedUrls = <String>[];
      DesktopMediaBridge.openIinaUrlOverride = (url) async {
        launchedUrls.add(url);
        return const OpenAppResult(ok: true, appName: 'IINA');
      };

      const item = HubItemRecord(
        id: 'screen-ol-1',
        kind: 'screen',
        title: '梦响年代',
        mediaType: 'tv',
        watchSource: HubWatchSource(
          kind: 'openlist',
          openlistPath: '/tv/梦响年代',
          openlistIsDir: true,
          openlistLastFile: '/tv/梦响年代/S01E01.mkv',
        ),
      );
      api.hubItems.add(
        const HubItemSummary(
          item: item,
          userParticipant: HubParticipantRecord(
            itemId: 'screen-ol-1',
            actor: 'user',
            status: 'doing',
            mode: 'together',
            progressLabel: '第 1 集',
          ),
        ),
      );
      api.fakeOpenListPlayback = const HubOpenListPlayback(
        filePath: '/tv/梦响年代/S01E01.mkv',
        fileName: 'S01E01.mkv',
        playUrl: 'play-ep1',
        iinaUrl: 'iina://weblink?url=ep1',
        isDirSource: true,
        episodes: [
          HubOpenListEpisode(
            name: 'S01E01.mkv',
            path: '/tv/梦响年代/S01E01.mkv',
            size: 1024,
            season: 1,
            episode: 1,
            label: 'S01E01',
          ),
          HubOpenListEpisode(
            name: 'S01E02.mkv',
            path: '/tv/梦响年代/S01E02.mkv',
            size: 1024,
            season: 1,
            episode: 2,
            label: 'S01E02',
          ),
        ],
        itemId: 'screen-ol-1',
        title: '梦响年代',
      );

      final controller = await _createController(api, overlayBridge: _TestOverlayBridge());
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: SingleChildScrollView(
              child: ActivityCardBody(
                controller: controller,
                onAfterEnd: () {},
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 空闲态 OpenList 剧集展示「一起看」「独看」「选集」
      expect(find.byKey(const Key('recent_screen_watch_together_button')), findsOneWidget);
      expect(find.byKey(const Key('recent_screen_watch_solo_button')), findsOneWidget);
      expect(find.byKey(const Key('recent_screen_episodes_button')), findsOneWidget);

      // 点「选集」弹出选集对话框，默认选中「播并一起看」
      await tester.tap(find.byKey(const Key('recent_screen_episodes_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('openlist_episode_picker_dialog')), findsOneWidget);
      final togetherChip = tester.widget<ChoiceChip>(
        find.widgetWithText(ChoiceChip, '播并一起看'),
      );
      expect(togetherChip.selected, isTrue);

      // 点选第 1 集自动唤起 IINA 并开启一起看
      await tester.tap(find.text('S01E01'));
      await tester.pumpAndSettle();
      expect(launchedUrls, ['iina://weblink?url=ep1']);
      expect(api.startedCinemaModes, ['together']);

      // 伴看进行中：快捷入口展示「下一集」与「选集」，点击「下一集」保持一起看模式切到第 2 集
      expect(find.byKey(const Key('recent_screen_next_episode_button')), findsOneWidget);
      expect(find.byKey(const Key('recent_screen_episodes_button')), findsOneWidget);

      api.fakeOpenListPlayback = const HubOpenListPlayback(
        filePath: '/tv/梦响年代/S01E01.mkv',
        fileName: 'S01E01.mkv',
        playUrl: 'play-ep2',
        iinaUrl: 'iina://weblink?url=ep2',
        isDirSource: true,
        episodes: [
          HubOpenListEpisode(
            name: 'S01E01.mkv',
            path: '/tv/梦响年代/S01E01.mkv',
            size: 1024,
            season: 1,
            episode: 1,
            label: 'S01E01',
          ),
          HubOpenListEpisode(
            name: 'S01E02.mkv',
            path: '/tv/梦响年代/S01E02.mkv',
            size: 1024,
            season: 1,
            episode: 2,
            label: 'S01E02',
          ),
        ],
        itemId: 'screen-ol-1',
        title: '梦响年代',
      );

      await tester.tap(find.byKey(const Key('recent_screen_next_episode_button')));
      await tester.pumpAndSettle();
      expect(launchedUrls.last, 'iina://weblink?url=ep2');
      expect(controller.activeActivityNotifier.value?.isTogetherCinema, isTrue);

      // 回归：伴看进行中但剧名尚为空/占位时，不应误绑架子里的第一部 OpenList 剧集
      controller.activeActivityNotifier.value = const ActivitySessionView(
        id: 'act-untitled',
        slug: 'cinema',
        title: '一起看视频',
        topicHint: '',
        status: 'active',
        startedAt: 1,
        lastHeartbeatAt: 1,
        metadata: <String, dynamic>{'watchMode': 'together'},
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('recent_screen_quick_watch')), findsNothing);

      // 回归：当前路径非空但未在 episodes 中命中时，提示点「选集」确认而非静默重播第 1 集
      api.fakeOpenListPlayback = const HubOpenListPlayback(
        filePath: '/tv/梦响年代/已重命名.mkv',
        fileName: '已重命名.mkv',
        playUrl: 'play-ep1',
        iinaUrl: 'iina://weblink?url=ep1',
        isDirSource: true,
        episodes: [
          HubOpenListEpisode(
            name: 'S01E01.mkv',
            path: '/tv/梦响年代/S01E01.mkv',
            size: 1024,
            season: 1,
            episode: 1,
            label: 'S01E01',
          ),
        ],
        itemId: 'screen-ol-1',
        title: '梦响年代',
      );
      controller.activeActivityNotifier.value = const ActivitySessionView(
        id: 'act-ol-1',
        slug: 'cinema',
        title: '梦响年代',
        topicHint: '',
        status: 'active',
        startedAt: 1,
        lastHeartbeatAt: 1,
        metadata: <String, dynamic>{'watchMode': 'together'},
      );
      await tester.pumpAndSettle();
      final launchesBeforeMiss = launchedUrls.length;
      await tester.tap(find.byKey(const Key('recent_screen_next_episode_button')));
      await tester.pumpAndSettle();
      expect(launchedUrls.length, launchesBeforeMiss);
      expect(find.textContaining('未定位到当前集数'), findsOneWidget);
    });

    testWidgets('快捷续看遇到伴看开启 warning 时保留抽屉并展示提示，模糊匹配优先最长剧名', (tester) async {
      debugDefaultTargetPlatformOverride = TargetPlatform.macOS;
      addTearDown(() => debugDefaultTargetPlatformOverride = null);
      DesktopMediaBridge.openAppByBundleIdOverride = (bundleId) async =>
          const OpenAppResult(ok: true, appName: 'Bilibili');
      final api = _StartFailingCinemaApiClient()..startError = '伴看桥未就绪';
      api.hubItems.addAll(const [
        HubItemSummary(
          item: HubItemRecord(
            id: 'screen-short',
            kind: 'screen',
            title: '爱情',
            mediaType: 'tv',
            watchSource: HubWatchSource(
              kind: 'openlist',
              openlistPath: '/tv/爱情',
              openlistIsDir: true,
            ),
          ),
          userParticipant: HubParticipantRecord(
            itemId: 'screen-short',
            actor: 'user',
            status: 'doing',
            mode: 'together',
          ),
        ),
        HubItemSummary(
          item: HubItemRecord(
            id: 'screen-long',
            kind: 'screen',
            title: '爱情公寓',
            mediaType: 'tv',
            watchSource: HubWatchSource(
              kind: 'openlist',
              openlistPath: '/tv/爱情公寓',
              openlistIsDir: true,
            ),
          ),
          userParticipant: HubParticipantRecord(
            itemId: 'screen-long',
            actor: 'user',
            status: 'doing',
            mode: 'together',
          ),
        ),
        HubItemSummary(
          item: HubItemRecord(
            id: 'screen-bili',
            kind: 'screen',
            title: '漫长的季节',
            mediaType: 'tv',
            watchSource: HubWatchSource(
              kind: 'app',
              appName: '哔哩哔哩',
              bundleId: 'com.bilibili.bilibiliPC',
            ),
          ),
          userParticipant: HubParticipantRecord(
            itemId: 'screen-bili',
            actor: 'user',
            status: 'doing',
            mode: 'together',
          ),
        ),
      ]);
      var afterEndCalls = 0;
      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: SingleChildScrollView(
              child: ActivityCardBody(
                controller: controller,
                onAfterEnd: () => afterEndCalls += 1,
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();

      // 模糊匹配优先最长剧名：《爱情公寓 第1集》应命中《爱情公寓》而非列表靠前的《爱情》
      controller.activeActivityNotifier.value = const ActivitySessionView(
        id: 'act-fuzzy',
        slug: 'cinema',
        title: '爱情公寓 第1集',
        topicHint: '',
        status: 'active',
        startedAt: 1,
        lastHeartbeatAt: 1,
        metadata: <String, dynamic>{'watchMode': 'together'},
      );
      await tester.pumpAndSettle();
      expect(find.text('《爱情公寓》'), findsOneWidget);

      // 空闲态快捷续看播放器成功但伴看开启失败（res.warning 非空）：不关闭抽屉并展示警告
      api.hubItems
        ..clear()
        ..add(
          const HubItemSummary(
            item: HubItemRecord(
              id: 'screen-bili',
              kind: 'screen',
              title: '漫长的季节',
              mediaType: 'tv',
              watchSource: HubWatchSource(
                kind: 'app',
                appName: '哔哩哔哩',
                bundleId: 'com.bilibili.bilibiliPC',
              ),
            ),
            userParticipant: HubParticipantRecord(
              itemId: 'screen-bili',
              actor: 'user',
              status: 'doing',
              mode: 'together',
            ),
          ),
        );
      controller.hubRevisionNotifier.value += 1;
      controller.activeActivityNotifier.value = null;
      await tester.pump(const Duration(milliseconds: 300));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('recent_screen_watch_together_button')));
      await tester.pumpAndSettle();
      expect(afterEndCalls, 0);
      expect(find.textContaining('未能开启一起看'), findsOneWidget);
    });

    test('SettingsSnapshot 解析并钳制 llm.maxInlineVideoDurationSec', () {
      final snap = SettingsSnapshot.fromJson(<String, dynamic>{
        'llm': <String, dynamic>{'maxInlineVideoDurationSec': 120},
      });
      expect(snap.maxInlineVideoDurationSec, 120);
      expect(snap.effectiveMaxInlineVideoDurationSec, 120.0);

      final outOfRange = SettingsSnapshot.fromJson(<String, dynamic>{
        'llm': <String, dynamic>{'maxInlineVideoDurationSec': 9999},
      });
      expect(outOfRange.maxInlineVideoDurationSec, isNull);
      expect(outOfRange.effectiveMaxInlineVideoDurationSec, 90.0);

      expect(snap.copyWith(recallEvalMode: true).maxInlineVideoDurationSec, 120);
    });

    testWidgets('影视详情页展示观看来源并支持补充/编辑移动端链接', (tester) async {
      final api = FakePsyberApiClient();
      const item = HubItemRecord(
        id: 'screen-3',
        kind: 'screen',
        title: '繁花',
        mediaType: 'tv',
        watchSource: HubWatchSource(
          kind: 'app',
          appName: '腾讯视频',
          bundleId: 'com.tencent.tenvideo',
        ),
      );
      api.hubDetails['screen-3'] = const HubItemDetail(
        item: item,
        userParticipant: HubParticipantRecord(
          itemId: 'screen-3',
          actor: 'user',
          status: 'doing',
          mode: 'solo',
        ),
      );

      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: ShelfDetailPage(
            controller: controller,
            itemId: 'screen-3',
          ),
        ),
      );
      await tester.pumpAndSettle();

      expect(find.byKey(const Key('hub_detail_watch_source_card')), findsOneWidget);
      expect(find.byKey(const Key('hub_detail_watch_source_launch')), findsOneWidget);

      await tester.tap(find.byKey(const Key('hub_detail_watch_source_edit')));
      await tester.pumpAndSettle();

      await tester.enterText(
        find.byKey(const Key('watch_source_url_input')),
        'https://v.qq.com/x/cover/blossoms',
      );
      await tester.tap(find.byKey(const Key('watch_source_save_button')));
      await tester.pumpAndSettle();

      expect(api.patchedHubItems.length, 1);
      expect(api.patchedHubItems.first.itemId, 'screen-3');
      expect(
        api.patchedHubItems.first.patch['watchSource'],
        {'url': 'https://v.qq.com/x/cover/blossoms'},
      );
    });

    testWidgets('Review 修复回归：链接校验失败保留输入并内联报错、HubWatchSource 兜底 kind、窄屏不挤压、控制台显示自启失败错误', (tester) async {
      // 1) HubWatchSource.fromJson 遇到未知/缺省 kind 时按 url 兜底
      final urlOnly = HubWatchSource.fromJson(const {'url': 'https://example.com/v'});
      expect(urlOnly.kind, 'url');
      final appOnly = HubWatchSource.fromJson(const {'bundleId': 'com.youku.mac'});
      expect(appOnly.kind, 'app');

      // 2) 链接编辑弹窗保存失败时不关窗、保留用户输入并展示内联错误
      final api = _RejectingPatchApiClient()..rejectMessage = '观看链接仅支持 http:// 或 https:// 网址';
      const item = HubItemRecord(
        id: 'screen-4',
        kind: 'screen',
        title: '测试剧集长标题防窄屏挤压测试',
        mediaType: 'tv',
        watchSource: HubWatchSource(
          kind: 'app',
          appName: '优酷',
          bundleId: 'com.youku.mac',
        ),
      );
      api.hubDetails['screen-4'] = const HubItemDetail(
        item: item,
        userParticipant: HubParticipantRecord(
          itemId: 'screen-4',
          actor: 'user',
          status: 'doing',
          mode: 'solo',
        ),
      );
      api.hubItems.add(
        const HubItemSummary(
          item: item,
          userParticipant: HubParticipantRecord(
            itemId: 'screen-4',
            actor: 'user',
            status: 'doing',
            mode: 'solo',
            progressValue: 10000,
            progressLabel: '第 1 集',
          ),
        ),
      );

      final controller = await _createController(api);
      addTearDown(controller.dispose);

      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: ShelfDetailPage(controller: controller, itemId: 'screen-4'),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const Key('hub_detail_watch_source_edit')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const Key('watch_source_url_input')), 'ftp://bad-url');
      await tester.tap(find.byKey(const Key('watch_source_save_button')));
      await tester.pumpAndSettle();

      // 弹窗仍打开，错误可见且输入未丢失
      expect(find.byKey(const Key('watch_source_url_input')), findsOneWidget);
      expect(find.text('观看链接仅支持 http:// 或 https:// 网址'), findsOneWidget);
      expect(
        tester.widget<TextField>(find.byKey(const Key('watch_source_url_input'))).controller?.text,
        'ftp://bad-url',
      );
      api.rejectMessage = null;
      await tester.enterText(find.byKey(const Key('watch_source_url_input')), 'https://v.youku.com/ok');
      await tester.tap(find.byKey(const Key('watch_source_save_button')));
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('watch_source_url_input')), findsNothing);
      expect(api.patchedHubItems.last.patch['watchSource'], {'url': 'https://v.youku.com/ok'});

      // 3) 窄屏（390x844）影院页卡片动作换行布局不溢出 + 控制台显示自启失败错误
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(() {
        tester.view.resetPhysicalSize();
        tester.view.resetDevicePixelRatio();
      });
      api.cinemaStartBridgeOverride = const CinemaBridgeInfo(
        configured: true,
        reachable: false,
        error: '模拟采集进程启动超时',
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: PsyberTheme.light(),
          home: Scaffold(
            body: CinemaPage(
              controller: controller,
              embedded: true,
              isWide: false,
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byKey(const Key('hub_screen_watch_screen-4')), findsOneWidget);
      expect(find.byKey(const Key('hub_screen_next_ep_screen-4')), findsOneWidget);
      await tester.tap(find.byKey(const Key('cinema_console_start_solo_button')));
      await tester.pumpAndSettle();
      expect(find.textContaining('模拟采集进程启动超时'), findsOneWidget);
      expect(tester.takeException(), isNull);
    });
  });
}
