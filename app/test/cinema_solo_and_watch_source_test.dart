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

void main() {
  tearDown(() {
    DesktopMediaBridge.openAppByBundleIdOverride = null;
    DesktopMediaBridge.openExternalUrlOverride = null;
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

    testWidgets('右抽屉最近活动在空闲态展示独看/一起看与最近在看一键续看，独看态隐藏搭话与悬浮开关', (tester) async {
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

      // 空闲态展示「独看记录」「开始一起看」与「继续观看《漫长的季节》」
      expect(find.byKey(const Key('start_solo_activity_button')), findsOneWidget);
      expect(find.byKey(const Key('start_activity_button')), findsOneWidget);
      expect(find.byKey(const Key('recent_screen_quick_watch')), findsOneWidget);

      await tester.tap(find.byKey(const Key('recent_screen_quick_watch')));
      await tester.pump();
      expect(launchedBundles, ['com.bilibili.bilibiliPC']);

      // 开启独看记录后隐藏主动搭话与全屏悬浮开关，展示热切换按钮
      await tester.tap(find.byKey(const Key('start_solo_activity_button')));
      await tester.pumpAndSettle();
      expect(find.text('独看记录中'), findsOneWidget);
      expect(find.byKey(const Key('cinema_card_proactive_switch')), findsNothing);
      expect(find.byKey(const Key('cinema_card_overlay_switch')), findsNothing);
      expect(find.byKey(const Key('cinema_card_switch_watch_mode_button')), findsOneWidget);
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
