import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:psyber_app/core/models/models.dart';
import 'package:psyber_app/core/network/api_client.dart' show ApiException;
import 'package:psyber_app/core/state/app_controller.dart';
import 'package:psyber_app/core/storage/session_storage.dart';
import 'package:psyber_app/features/hub/living_space_pages.dart';
import 'package:psyber_app/main.dart';
import 'package:psyber_app/shared/media_actions.dart';
import 'package:psyber_app/shared/theme.dart';

import 'psyber_app_test.dart' show FakePsyberApiClient;

class _FailingSendPhase2ApiClient extends FakePsyberApiClient {
  bool shouldFailSend = false;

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
    if (shouldFailSend) {
      throw const ApiException(
        code: 'UNAVAILABLE',
        message: '网络暂时不可用',
        statusCode: 503,
      );
    }
    return super.sendMessage(
      profile,
      clientMessageId: clientMessageId,
      content: content,
      attachments: attachments,
      stickerId: stickerId,
      videoClip: videoClip,
      voiceClip: voiceClip,
      urgent: urgent,
      doorNote: doorNote,
    );
  }
}

Future<AppController> _bootPhase2Controller(FakePsyberApiClient api) async {
  final storage = MemorySessionStorage();
  await storage.save(
    const ConnectionProfile(
      baseUrl: 'http://127.0.0.1:3847',
      token: 'phase2-token',
      deviceId: 'dev-phase2',
      deviceName: 'Phase 2 Test Device',
      instanceId: 'inst-test-001',
    ),
  );
  final controller = AppController(api: api, storage: storage);
  await controller.initialize();
  return controller;
}

void main() {
  testWidgets('桌面端全局悬浮气泡在对话页自动隐藏、在生活空间显示，并支持原地发纯文本与回到完整对话页', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootPhase2Controller(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 默认处于主对话空间时，全局悬浮气泡自动隐藏
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);

    // 2. 切到书架空间后，全局悬浮气泡显现
    await tester.tap(find.text('书架').first);
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    // 3. 全屏灯箱打开期间，全局悬浮气泡自动隐藏，关闭后恢复
    psyberFullscreenLightboxCountNotifier.value = 1;
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);
    psyberFullscreenLightboxCountNotifier.value = 0;
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    // 4. 点击展开桌面轻玻璃浮窗，发送纯用户文本（严禁拼接场景前缀）
    await tester.tap(find.byKey(const Key('chat_float_bubble_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_desktop_panel')), findsOneWidget);

    const pureText = '顺手问一句，这本值得继续读吗';
    await tester.enterText(
      find.byKey(const Key('chat_float_composer_input')),
      pureText,
    );
    await tester.tap(find.byKey(const Key('chat_float_send_btn')));
    await tester.pumpAndSettle();
    expect(api.sentPayloads, isNotEmpty);
    expect(api.sentPayloads.last['content'], equals(pureText));

    // 5. 点击「回到完整对话页」切回主对话页并收起浮窗
    await tester.tap(find.byKey(const Key('chat_float_open_full_chat_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_desktop_panel')), findsNothing);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);
    expect(controller.activeRoomSpaceNotifier.value, 'chat');
  });

  testWidgets('移动端全局悬浮气泡弹出半屏抽屉，且宽屏阅读器侧栏展开时自动隐藏', (tester) async {
    tester.view.physicalSize = const Size(430, 780);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    final controller = await _bootPhase2Controller(api);
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 切到唱片机空间（移动端），悬浮气泡可见
    controller.requestNavigateToSpace('turntable');
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    // 移动端点击弹出半屏浅玻璃抽屉，期间气泡按钮自动退让隐藏不遮挡发送区
    await tester.tap(find.byKey(const Key('chat_float_bubble_button')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsOneWidget);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);

    // 关闭抽屉回到原页面，气泡按钮恢复
    await tester.tap(find.byKey(const Key('chat_float_close_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_mobile_sheet')), findsNothing);
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);
    expect(controller.activeRoomSpaceNotifier.value, 'turntable');

    // 切回宽屏并模拟阅读器右侧栏展开/收起
    tester.view.physicalSize = const Size(1280, 820);
    await tester.pumpAndSettle();
    controller.updateReaderOverlayState(
      const ReaderOverlayState(active: true, wideSidePanelOpen: true),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsNothing);

    controller.updateReaderOverlayState(
      const ReaderOverlayState(active: true, wideSidePanelOpen: false),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);
  });

  testWidgets('根级迷你唱片胶囊点击打开抽屉并可通过「打开唱片机」直达唱片机空间', (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      localTrackCount: 1,
      neteaseAuth: NeteaseAuthStatusView(enabled: false, isLoggedIn: false),
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: false,
        currentTrack: MusicTrackView(
          id: 'local:demo.mp3',
          source: 'local',
          externalId: 'demo.mp3',
          title: '夜雨钢琴曲',
          artist: '本地曲库',
          streamUrl: '/api/v1/music/local/local%3Ademo.mp3/stream',
          durationSec: 210,
        ),
      ),
    );
    final controller = await _bootPhase2Controller(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 根级仅存在唯一一个迷你唱片胶囊
    expect(find.byKey(const Key('music_mini_capsule')), findsOneWidget);

    // 打开唱片抽屉并点击「打开唱片机」
    await tester.tap(find.byKey(const Key('music_mini_capsule')));
    await tester.pumpAndSettle();
    expect(
      find.byKey(const Key('music_drawer_open_turntable_btn')),
      findsOneWidget,
    );

    await tester.tap(find.byKey(const Key('music_drawer_open_turntable_btn')));
    await tester.pumpAndSettle();
    expect(controller.activeRoomSpaceNotifier.value, 'turntable');
    expect(find.byKey(const Key('turntable_space_page')), findsOneWidget);
  });

  testWidgets('TurntablePage 完整内联播控台在窄屏下无溢出并支持声景、歌词与队列展开', (tester) async {
    tester.view.physicalSize = const Size(390, 660);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = FakePsyberApiClient();
    const trackA = MusicTrackView(
      id: 'local:a.mp3',
      source: 'local',
      externalId: 'a.mp3',
      title: '晴朗午后',
      artist: '林间乐队',
      album: '秋日唱片',
      streamUrl: '/api/v1/music/local/local%3Aa.mp3/stream',
      durationSec: 240,
    );
    const trackB = MusicTrackView(
      id: 'local:b.mp3',
      source: 'local',
      externalId: 'b.mp3',
      title: '晚风微凉',
      artist: '林间乐队',
      streamUrl: '/api/v1/music/local/local%3Ab.mp3/stream',
      durationSec: 195,
    );
    api.musicOverview = const MusicOverviewView(
      enabled: true,
      localTrackCount: 2,
      neteaseAuth: NeteaseAuthStatusView(enabled: false, isLoggedIn: false),
      state: MusicPlaybackStateView(
        soundTrackMode: 'music',
        isPlaying: false,
        currentTrack: trackA,
        queue: <MusicTrackView>[trackA, trackB],
        durationSec: 240,
        positionSec: 42,
      ),
    );
    final controller = await _bootPhase2Controller(api);
    await controller.musicController.loadInitialState();
    addTearDown(() async {
      await api.closeStream();
      controller.dispose();
    });

    await tester.pumpWidget(
      MaterialApp(
        theme: PsyberTheme.light(),
        home: Scaffold(
          body: TurntablePage(
            controller: controller,
            embedded: true,
            isWide: false,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('turntable_now_playing_strip')), findsOneWidget);
    expect(find.text('晴朗午后'), findsOneWidget);
    expect(find.byKey(const Key('turntable_progress_slider')), findsOneWidget);
    expect(find.byKey(const Key('turntable_play_pause_btn')), findsOneWidget);
    expect(find.byKey(const Key('turntable_noise_rain')), findsOneWidget);
    expect(find.byKey(const Key('turntable_noise_breeze')), findsOneWidget);
    expect(find.byKey(const Key('turntable_noise_coffee')), findsOneWidget);
    expect(find.byKey(const Key('turntable_open_drawer_btn')), findsOneWidget);
    // 本地曲且未启用网易云时，不渲染无效红心与网易云音质按钮
    expect(find.byKey(const Key('turntable_like_btn')), findsNothing);
    expect(find.byKey(const Key('turntable_quality_btn')), findsNothing);

    // 在唱片机页内点开曲库抽屉时，不显示冗余的「打开唱片机」按钮
    await tester.tap(find.byKey(const Key('turntable_open_drawer_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('music_drawer_open_turntable_btn')), findsNothing);
    await tester.tap(find.byTooltip('关闭'));
    await tester.pumpAndSettle();

    // 展开队列查看排队曲目
    await tester.tap(find.byKey(const Key('turntable_queue_toggle_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('turntable_queue_panel')), findsOneWidget);
    expect(find.text('晚风微凉'), findsOneWidget);
  });

  testWidgets('Phase 2 审查回归：浮窗过滤内部回执与系统通知、发送失败保留原文提示、阅读态计未读与 dispose 防护',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 820);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = _FailingSendPhase2ApiClient()
      ..history = <TimelineItem>[
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_real_1',
          'seq': 1,
          'sessionId': 'sess_1',
          'turnId': 'turn_1',
          'role': 'assistant',
          'kind': 'chat',
          'content': '正常助手回复',
          'createdAt': 1795046400000,
        }),
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_note_opened',
          'seq': 2,
          'sessionId': 'system',
          'turnId': 'sys_1',
          'role': 'system',
          'kind': 'hub.note.opened',
          'content': '对方拆阅了你的剧透批注',
          'createdAt': 1795046401000,
        }),
        TimelineItem.fromJson(const <String, dynamic>{
          'id': 'ev_door_notice',
          'seq': 3,
          'sessionId': 'system',
          'turnId': 'sys_2',
          'role': 'system',
          'kind': 'door.updated',
          'content': '门态更新通知',
          'createdAt': 1795046402000,
        }),
      ];
    final controller = await _bootPhase2Controller(api);
    addTearDown(() async {
      await api.closeStream();
    });

    await tester.pumpWidget(PsyberApp(controller: controller));
    await tester.pumpAndSettle();

    // 1. 从主对话页直进阅读器（无宽屏伴读栏）时，收到助手新回复应计入气泡未读数
    controller.updateReaderOverlayState(
      const ReaderOverlayState(active: true, wideSidePanelOpen: false),
    );
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_bubble_button')), findsOneWidget);

    api.emitSse(
      'message.created',
      const <String, dynamic>{
        'message': <String, dynamic>{
          'id': 'ev_reader_reply',
          'seq': 4,
          'sessionId': 'sess_1',
          'turnId': 'turn_2',
          'role': 'assistant',
          'kind': 'chat',
          'content': '阅读期间发来的消息',
          'createdAt': 1795046403000,
        },
      },
      id: '10',
    );
    await tester.pumpAndSettle();
    expect(controller.floatChatUnreadCountNotifier.value, 1);
    expect(find.byKey(const Key('chat_float_unread_badge')), findsOneWidget);

    // 2. 展开桌面浮窗：过滤掉 hub.note.opened 与系统通知，只展示真实聊天消息
    await tester.tap(find.byKey(const Key('chat_float_bubble_button')));
    await tester.pumpAndSettle();
    final panelFinder = find.byKey(const Key('chat_float_desktop_panel'));
    expect(
      find.descendant(of: panelFinder, matching: find.text('正常助手回复')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: panelFinder, matching: find.text('阅读期间发来的消息')),
      findsOneWidget,
    );
    expect(
      find.descendant(of: panelFinder, matching: find.text('对方拆阅了你的剧透批注')),
      findsNothing,
    );
    expect(
      find.descendant(of: panelFinder, matching: find.text('门态更新通知')),
      findsNothing,
    );

    // 3. 发送失败时保留用户输入草稿并展示错误条
    api.shouldFailSend = true;
    const failedDraft = '这条发送失败后不能丢失';
    await tester.enterText(
      find.byKey(const Key('chat_float_composer_input')),
      failedDraft,
    );
    await tester.tap(find.byKey(const Key('chat_float_send_btn')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('chat_float_send_error')), findsOneWidget);
    expect(find.text('网络暂时不可用'), findsOneWidget);
    expect(controller.chatDraftNotifier.value, failedDraft);

    // 4. controller.dispose() 后再调用叠层/空间 setter 不抛出已释放异常
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pumpAndSettle();
    controller.dispose();
    expect(
      () => controller.updateReaderOverlayState(const ReaderOverlayState()),
      returnsNormally,
    );
    expect(() => controller.setActiveRoomSpace('chat'), returnsNormally);
    expect(() => controller.setFloatChatExpanded(false), returnsNormally);
  });
}
